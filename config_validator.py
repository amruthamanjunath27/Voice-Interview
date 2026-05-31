"""
Environment Configuration Validator
Validates all required environment variables on startup
"""
import os
import logging

logger = logging.getLogger(__name__)

class ConfigValidator:
    """Validate environment configuration"""
    
    REQUIRED_CONFIGS = {
        'AZURE_OPENAI_KEY': 'Azure OpenAI API key',
        'AZURE_OPENAI_ENDPOINT': 'Azure OpenAI endpoint',
        'AZURE_SPEECH_KEY': 'Azure Speech API key',
        'AZURE_SPEECH_REGION': 'Azure Speech region',
        'AZURE_STORAGE_ACCOUNT': 'Azure Storage account name',
        'AZURE_STORAGE_KEY': 'Azure Storage key',
        'FLASK_SECRET_KEY': 'Flask secret key'
    }
    
    OPTIONAL_CONFIGS = {
        'AZURE_SEARCH_ENDPOINT': 'Azure AI Search endpoint',
        'AZURE_SEARCH_KEY': 'Azure AI Search key',
        'AZURE_SEARCH_INDEX': 'Azure AI Search index',
        'ADMIN_USERNAME': 'Admin username',
        'ADMIN_PASSWORD': 'Admin password'
    }
    
    @classmethod
    def validate(cls):
        """Validate all configurations"""
        missing = []
        warnings = []
        
        # Check required configs
        for key, description in cls.REQUIRED_CONFIGS.items():
            value = os.getenv(key)
            if not value:
                missing.append(f"{key} ({description})")
        
        # Check optional configs
        for key, description in cls.OPTIONAL_CONFIGS.items():
            value = os.getenv(key)
            if not value:
                warnings.append(f"{key} ({description})")
        
        # Log results
        if missing:
            logger.error(f"CRITICAL: Missing required configurations:\n  - " + "\n  - ".join(missing))
            logger.error("Application may not function correctly!")
        
        if warnings:
            logger.warning(f"Optional configurations not set:\n  - " + "\n  - ".join(warnings))
        
        if not missing and not warnings:
            logger.info("✓ All configurations validated successfully")
        
        return {
            'valid': len(missing) == 0,
            'missing': missing,
            'warnings': warnings
        }
    
    @classmethod
    def get_config_status(cls):
        """Get current configuration status"""
        status = {}
        
        for key in list(cls.REQUIRED_CONFIGS.keys()) + list(cls.OPTIONAL_CONFIGS.keys()):
            value = os.getenv(key)
            status[key] = {
                'configured': bool(value),
                'value_length': len(value) if value else 0
            }
        
        return status
