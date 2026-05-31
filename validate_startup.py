"""
Pre-Startup Validation Script
Run this before starting the application to catch configuration issues
"""
import os
import sys
from dotenv import load_dotenv

load_dotenv()

def validate_environment():
    """Validate all environment variables"""
    print("=" * 60)
    print("VOICE AGENT - PRE-STARTUP VALIDATION")
    print("=" * 60)
    
    errors = []
    warnings = []
    
    # Required configurations
    required = {
        'AZURE_OPENAI_KEY': os.getenv('AZURE_OPENAI_KEY'),
        'AZURE_OPENAI_ENDPOINT': os.getenv('AZURE_OPENAI_ENDPOINT'),
        'AZURE_SPEECH_KEY': os.getenv('AZURE_SPEECH_KEY'),
        'AZURE_SPEECH_REGION': os.getenv('AZURE_SPEECH_REGION'),
        'AZURE_STORAGE_ACCOUNT': os.getenv('AZURE_STORAGE_ACCOUNT'),
        'AZURE_STORAGE_KEY': os.getenv('AZURE_STORAGE_KEY')
    }
    
    # Optional configurations
    optional = {
        'AZURE_SEARCH_ENDPOINT': os.getenv('AZURE_SEARCH_ENDPOINT'),
        'AZURE_SEARCH_KEY': os.getenv('AZURE_SEARCH_KEY'),
        'FLASK_SECRET_KEY': os.getenv('FLASK_SECRET_KEY'),
        'ADMIN_USERNAME': os.getenv('ADMIN_USERNAME'),
        'ADMIN_PASSWORD': os.getenv('ADMIN_PASSWORD')
    }
    
    print("\n1. CHECKING REQUIRED CONFIGURATIONS...")
    for key, value in required.items():
        if not value:
            errors.append(f"❌ {key} is not set")
            print(f"   ❌ {key}: NOT SET")
        else:
            print(f"   ✅ {key}: SET ({len(value)} chars)")
    
    print("\n2. CHECKING OPTIONAL CONFIGURATIONS...")
    for key, value in optional.items():
        if not value:
            warnings.append(f"⚠️  {key} is not set")
            print(f"   ⚠️  {key}: NOT SET")
        else:
            print(f"   ✅ {key}: SET ({len(value)} chars)")
    
    # Test Azure connectivity
    print("\n3. TESTING AZURE SERVICE CONNECTIVITY...")
    
    # Test OpenAI
    try:
        import requests
        if required['AZURE_OPENAI_KEY'] and required['AZURE_OPENAI_ENDPOINT']:
            url = f"{required['AZURE_OPENAI_ENDPOINT']}openai/deployments/{os.getenv('AZURE_OPENAI_DEPLOYMENT', 'gpt-35-turbo')}/chat/completions?api-version=2024-08-01-preview"
            headers = {'api-key': required['AZURE_OPENAI_KEY'], 'Content-Type': 'application/json'}
            body = {'messages': [{'role': 'user', 'content': 'test'}], 'max_tokens': 5}
            response = requests.post(url, headers=headers, json=body, timeout=10)
            if response.status_code == 200:
                print("   ✅ Azure OpenAI: CONNECTED")
            else:
                errors.append(f"Azure OpenAI returned {response.status_code}")
                print(f"   ❌ Azure OpenAI: ERROR ({response.status_code})")
        else:
            print("   ⏭️  Azure OpenAI: SKIPPED (not configured)")
    except Exception as e:
        errors.append(f"Azure OpenAI connection failed: {str(e)}")
        print(f"   ❌ Azure OpenAI: FAILED ({str(e)[:50]})")
    
    # Test Speech
    try:
        if required['AZURE_SPEECH_KEY'] and required['AZURE_SPEECH_REGION']:
            url = f"https://{required['AZURE_SPEECH_REGION']}.api.cognitive.microsoft.com/sts/v1.0/issueToken"
            headers = {'Ocp-Apim-Subscription-Key': required['AZURE_SPEECH_KEY']}
            response = requests.post(url, headers=headers, timeout=10)
            if response.status_code == 200:
                print("   ✅ Azure Speech: CONNECTED")
            else:
                errors.append(f"Azure Speech returned {response.status_code}")
                print(f"   ❌ Azure Speech: ERROR ({response.status_code})")
        else:
            print("   ⏭️  Azure Speech: SKIPPED (not configured)")
    except Exception as e:
        errors.append(f"Azure Speech connection failed: {str(e)}")
        print(f"   ❌ Azure Speech: FAILED ({str(e)[:50]})")
    
    # Test Storage
    try:
        if required['AZURE_STORAGE_ACCOUNT'] and required['AZURE_STORAGE_KEY']:
            from azure.storage.blob import BlobServiceClient
            blob_client = BlobServiceClient(
                account_url=f"https://{required['AZURE_STORAGE_ACCOUNT']}.blob.core.windows.net",
                credential=required['AZURE_STORAGE_KEY']
            )
            # Try to list containers
            list(blob_client.list_containers(max_results=1))
            print("   ✅ Azure Storage: CONNECTED")
        else:
            print("   ⏭️  Azure Storage: SKIPPED (not configured)")
    except Exception as e:
        errors.append(f"Azure Storage connection failed: {str(e)}")
        print(f"   ❌ Azure Storage: FAILED ({str(e)[:50]})")
    
    # Check file structure
    print("\n4. CHECKING FILE STRUCTURE...")
    required_files = [
        'app.py',
        'error_handler.py',
        'service_wrapper.py',
        'config_validator.py',
        'models.py',
        'requirements.txt',
        '.env'
    ]
    
    for file in required_files:
        if os.path.exists(file):
            print(f"   ✅ {file}: EXISTS")
        else:
            errors.append(f"Missing file: {file}")
            print(f"   ❌ {file}: MISSING")
    
    # Summary
    print("\n" + "=" * 60)
    print("VALIDATION SUMMARY")
    print("=" * 60)
    
    if errors:
        print(f"\n❌ ERRORS FOUND ({len(errors)}):")
        for error in errors:
            print(f"   • {error}")
    
    if warnings:
        print(f"\n⚠️  WARNINGS ({len(warnings)}):")
        for warning in warnings:
            print(f"   • {warning}")
    
    if not errors and not warnings:
        print("\n✅ ALL CHECKS PASSED - READY TO START")
        return True
    elif not errors:
        print("\n⚠️  WARNINGS PRESENT - CAN START WITH LIMITED FEATURES")
        return True
    else:
        print("\n❌ CRITICAL ERRORS - CANNOT START")
        print("\nFix the errors above and run this script again.")
        return False

if __name__ == '__main__':
    success = validate_environment()
    sys.exit(0 if success else 1)
