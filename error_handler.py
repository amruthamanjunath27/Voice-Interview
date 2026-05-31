"""
Centralized Error Handling Module
Handles all exceptions, validation, and fallback mechanisms
"""
import logging
from functools import wraps
from flask import jsonify, request
import traceback

logger = logging.getLogger(__name__)

class AppError(Exception):
    """Base application error"""
    def __init__(self, message, status_code=500, error_type='internal_error'):
        self.message = message
        self.status_code = status_code
        self.error_type = error_type
        super().__init__(self.message)

class ValidationError(AppError):
    def __init__(self, message):
        super().__init__(message, 400, 'validation_error')

class ExternalServiceError(AppError):
    def __init__(self, message, service_name):
        super().__init__(f"{service_name}: {message}", 503, 'service_unavailable')
        self.service_name = service_name

def handle_errors(f):
    """Decorator for route error handling"""
    @wraps(f)
    def wrapper(*args, **kwargs):
        try:
            return f(*args, **kwargs)
        except ValidationError as e:
            logger.warning(f"Validation error in {f.__name__}: {e.message}")
            return jsonify({'error': e.message, 'type': e.error_type}), e.status_code
        except ExternalServiceError as e:
            logger.error(f"External service error in {f.__name__}: {e.message}")
            return jsonify({'error': e.message, 'type': e.error_type, 'service': e.service_name}), e.status_code
        except AppError as e:
            logger.error(f"App error in {f.__name__}: {e.message}")
            return jsonify({'error': e.message, 'type': e.error_type}), e.status_code
        except Exception as e:
            logger.error(f"Unhandled error in {f.__name__}: {str(e)}\n{traceback.format_exc()}")
            return jsonify({'error': 'Internal server error', 'type': 'internal_error'}), 500
    return wrapper

def validate_required_fields(data, fields):
    """Validate required fields in request data"""
    missing = [f for f in fields if not data.get(f)]
    if missing:
        raise ValidationError(f"Missing required fields: {', '.join(missing)}")

def safe_json_parse(data, default=None):
    """Safely parse JSON with fallback"""
    try:
        return data if isinstance(data, dict) else default or {}
    except:
        return default or {}

def register_error_handlers(app):
    """Register global error handlers"""
    
    @app.errorhandler(404)
    def not_found(e):
        return jsonify({'error': 'Resource not found', 'type': 'not_found'}), 404
    
    @app.errorhandler(405)
    def method_not_allowed(e):
        return jsonify({'error': 'Method not allowed', 'type': 'method_not_allowed'}), 405
    
    @app.errorhandler(500)
    def internal_error(e):
        logger.error(f"Internal server error: {str(e)}")
        return jsonify({'error': 'Internal server error', 'type': 'internal_error'}), 500
    
    @app.errorhandler(Exception)
    def handle_exception(e):
        logger.error(f"Unhandled exception: {str(e)}\n{traceback.format_exc()}")
        return jsonify({'error': 'An unexpected error occurred', 'type': 'internal_error'}), 500
