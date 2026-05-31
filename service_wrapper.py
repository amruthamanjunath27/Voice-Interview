"""
External Service Wrapper with Retry and Fallback
Handles Azure OpenAI, Speech, Storage with resilience
"""
import json
import time
import logging
import requests
from functools import wraps
from error_handler import ExternalServiceError

logger = logging.getLogger(__name__)


def retry_on_failure(max_retries=3, delay=1, backoff=2):
    """
    Retry decorator with exponential backoff.

    FIX 1: The original only caught requests.Timeout and requests.ConnectionError.
            But AzureOpenAIService.call() and AzureSpeechService.get_token() both
            caught those exceptions FIRST inside their own try/except blocks and
            re-raised them as ExternalServiceError — so the decorator never saw the
            original network errors and retries never happened.

            Fix: also catch ExternalServiceError here so that timeout/connection
            errors wrapped inside the service methods are still retried.

    FIX 2: Removed the unreachable `raise ExternalServiceError("Max retries exceeded")`
            after the while loop — that line could never execute because the loop
            always either returns or raises from inside.
    """
    def decorator(f):
        @wraps(f)
        def wrapper(*args, **kwargs):
            retries = 0
            current_delay = delay

            while retries < max_retries:
                try:
                    return f(*args, **kwargs)

                except (requests.Timeout, requests.ConnectionError, ExternalServiceError) as e:
                    retries += 1
                    if retries >= max_retries:
                        logger.error(f"{f.__name__} failed after {max_retries} retries: {e}")
                        raise ExternalServiceError(
                            f"Service unavailable after {max_retries} retries", f.__name__
                        )
                    logger.warning(
                        f"{f.__name__} failed (attempt {retries}/{max_retries}), "
                        f"retrying in {current_delay}s — {e}"
                    )
                    time.sleep(current_delay)
                    current_delay *= backoff

                except Exception as e:
                    # Non-retryable error (auth failure, bad request, etc.)
                    logger.error(f"{f.__name__} non-retryable error: {e}")
                    raise

        return wrapper
    return decorator


class AzureOpenAIService:
    """Azure OpenAI service with error handling"""

    def __init__(self, endpoint, key, deployment, timeout=60):
        self.endpoint   = endpoint
        self.key        = key
        self.deployment = deployment
        self.timeout    = timeout

    @retry_on_failure(max_retries=3, delay=1)
    def call(self, prompt, use_json=True, temperature=0.7):
        """
        Call Azure OpenAI with retry logic.

        FIX: Moved json import to top of file. Internal exceptions are raised
             as ExternalServiceError so the retry decorator can catch them.
        """
        if not self.key or not self.endpoint:
            raise ExternalServiceError("Azure OpenAI not configured", "AzureOpenAI")

        url = (
            f"{self.endpoint}openai/deployments/{self.deployment}"
            f"/chat/completions?api-version=2024-08-01-preview"
        )
        headers = {'Content-Type': 'application/json', 'api-key': self.key}
        body = {
            'messages': [{'role': 'user', 'content': prompt}],
            'temperature': temperature
        }
        if use_json:
            body['response_format'] = {'type': 'json_object'}

        # FIX: Let requests.Timeout propagate — the decorator will catch and retry it.
        response = requests.post(url, headers=headers, json=body, timeout=self.timeout)

        try:
            response.raise_for_status()
        except requests.HTTPError as e:
            if e.response.status_code == 429:
                raise ExternalServiceError("Rate limit exceeded", "AzureOpenAI")
            elif e.response.status_code == 401:
                # Auth errors are NOT retryable — raise a plain exception so the
                # decorator's `except Exception` branch re-raises immediately.
                raise ValueError("Invalid Azure OpenAI API key")
            raise ExternalServiceError(f"HTTP {e.response.status_code}", "AzureOpenAI")

        try:
            data    = response.json()
            content = data['choices'][0]['message']['content']
            return json.loads(content) if use_json else content
        except (KeyError, json.JSONDecodeError) as e:
            raise ExternalServiceError(f"Unexpected response format: {e}", "AzureOpenAI")


class AzureSpeechService:
    """Azure Speech service with error handling"""

    def __init__(self, key, region, timeout=30):
        self.key     = key
        self.region  = region
        self.timeout = timeout

    @retry_on_failure(max_retries=3, delay=1)
    def get_token(self):
        """
        Get speech token with retry.

        FIX: Let requests.Timeout propagate so the decorator can retry it.
        """
        if not self.key or not self.region:
            raise ExternalServiceError("Azure Speech not configured", "AzureSpeech")

        url     = f"https://{self.region}.api.cognitive.microsoft.com/sts/v1.0/issueToken"
        headers = {'Ocp-Apim-Subscription-Key': self.key}

        # FIX: removed inner try/except — let Timeout reach the decorator
        response = requests.post(url, headers=headers, timeout=self.timeout)

        try:
            response.raise_for_status()
        except requests.HTTPError as e:
            raise ExternalServiceError(f"Speech token HTTP {e.response.status_code}", "AzureSpeech")

        return {'token': response.text, 'region': self.region}


class AzureStorageService:
    """Azure Storage service with error handling"""

    def __init__(self, blob_client, container):
        self.blob_client = blob_client
        self.container   = container

    def upload(self, blob_name, data):
        """Upload with error handling"""
        try:
            if not self.blob_client:
                logger.warning("Storage not configured, skipping upload")
                return False
            blob = self.blob_client.get_blob_client(
                container=self.container, blob=blob_name
            )
            blob.upload_blob(json.dumps(data), overwrite=True)
            return True
        except Exception as e:
            logger.error(f"Storage upload failed: {e}")
            return False

    def download(self, blob_name):
        """Download with error handling"""
        if not self.blob_client:
            raise ExternalServiceError("Storage not configured", "AzureStorage")
        try:
            blob = self.blob_client.get_blob_client(
                container=self.container, blob=blob_name
            )
            return json.loads(blob.download_blob().readall())
        except ExternalServiceError:
            raise
        except Exception as e:
            raise ExternalServiceError(f"Failed to download {blob_name}: {e}", "AzureStorage")

    def list_blobs(self, prefix=None):
        """List blobs with error handling"""
        try:
            if not self.blob_client:
                return []
            container = self.blob_client.get_container_client(self.container)
            if prefix:
                return list(container.list_blobs(name_starts_with=prefix))
            return list(container.list_blobs())
        except Exception as e:
            logger.error(f"Failed to list blobs: {e}")
            return []
