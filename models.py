import json
import logging
from datetime import datetime
from azure.storage.blob import BlobServiceClient
from azure.data.tables import TableServiceClient, TableEntity
from azure.core.credentials import AzureNamedKeyCredential
from werkzeug.security import generate_password_hash, check_password_hash
import os

logger = logging.getLogger(__name__)


class JobDescription:
    def __init__(self, blob_service_client):
        self.blob_service = blob_service_client
        self.container    = 'jobdescription'
        self._ensure_container()

    def _ensure_container(self):
        try:
            self.blob_service.create_container(self.container)
        except Exception:
            pass  # Container already exists

    def create(self, title, description, requirements, experience_level, department):
        jd_id = f"jd_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
        data  = {
            'id':               jd_id,
            'title':            title,
            'description':      description,
            'requirements':     requirements,
            'experience_level': experience_level,
            'department':       department,
            'created_at':       datetime.now().isoformat(),
            'updated_at':       datetime.now().isoformat(),
        }
        blob_client = self.blob_service.get_blob_client(
            container=self.container, blob=f"{jd_id}.json"
        )
        blob_client.upload_blob(json.dumps(data), overwrite=True)
        return data

    def get_all(self):
        container_client = self.blob_service.get_container_client(self.container)
        jds = []
        for blob in container_client.list_blobs():
            blob_client = self.blob_service.get_blob_client(
                container=self.container, blob=blob.name
            )
            jds.append(json.loads(blob_client.download_blob().readall()))
        # FIX: safe fallback on missing created_at prevents TypeError crash
        return sorted(jds, key=lambda x: x.get('created_at') or '', reverse=True)

    def get_by_id(self, jd_id):
        blob_client = self.blob_service.get_blob_client(
            container=self.container, blob=f"{jd_id}.json"
        )
        return json.loads(blob_client.download_blob().readall())

    def update(self, jd_id, title, description, requirements, experience_level, department):
        data = self.get_by_id(jd_id)
        data.update({
            'title':            title,
            'description':      description,
            'requirements':     requirements,
            'experience_level': experience_level,
            'department':       department,
            'updated_at':       datetime.now().isoformat(),
        })
        blob_client = self.blob_service.get_blob_client(
            container=self.container, blob=f"{jd_id}.json"
        )
        blob_client.upload_blob(json.dumps(data), overwrite=True)
        return data

    def delete(self, jd_id):
        blob_client = self.blob_service.get_blob_client(
            container=self.container, blob=f"{jd_id}.json"
        )
        blob_client.delete_blob()
        return True


class Candidate:
    def __init__(self, blob_service_client):
        self.blob_service = blob_service_client
        self.container    = 'report'
        # FIX: ensure container exists on init, same as JobDescription does
        self._ensure_container()

    def _ensure_container(self):
        try:
            self.blob_service.create_container(self.container)
        except Exception:
            pass  # Container already exists

    def create_session(self, session_id, candidate_name, jd_title, hr_name):
        """Create new interview session with timing info"""
        return {
            'session_id':     session_id,
            'candidate_name': candidate_name,
            'jd_title':       jd_title,
            'hr_name':        hr_name,
            'started_at':     datetime.now().isoformat(),
            'questions':      [],
            'status':         'in_progress',
        }

    def add_answer(self, session_data, question, answer, duration, score):
        """Add answer with duration tracking"""
        session_data['questions'].append({
            'question':    question,
            'answer':      answer,
            'duration':    duration,
            'score':       score,
            'answered_at': datetime.now().isoformat(),
        })
        return session_data

    def get_all(self):
        container_client = self.blob_service.get_container_client(self.container)
        candidates = []
        for blob in container_client.list_blobs():
            blob_client = self.blob_service.get_blob_client(
                container=self.container, blob=blob.name
            )
            data = json.loads(blob_client.download_blob().readall())
            candidates.append({
                'session_id':     data.get('session_id'),
                'candidate_name': data.get('candidate_name', 'Anonymous'),
                'jd_title':       data.get('jd_title', 'N/A'),
                'hr_name':        data.get('hr_name', 'Unknown'),
                'timestamp':      data.get('timestamp'),
                'final_score':    data.get('report', {}).get('relevanceScore', {}).get('total', 0),
                'recommendation': data.get('report', {}).get('relevanceScore', {})
                                     .get('recommendation', {}).get('category', 'N/A'),
                'status':         data.get('status', 'Completed'),
            })
        # FIX: safe fallback on missing timestamp prevents TypeError crash on sort
        return sorted(candidates, key=lambda x: x.get('timestamp') or '', reverse=True)


class User:
    def __init__(self, table_service_client):
        self.table_service = table_service_client
        self.table_name    = 'users'
        self._ensure_table()

    def _ensure_table(self):
        try:
            self.table_service.create_table(self.table_name)
        except Exception:
            pass  # Table already exists

    def create(self, username, password, email, role='user'):
        """
        Create a new user.

        FIX: Passwords are now hashed using Werkzeug's pbkdf2 before storage.
             Plain-text passwords were previously stored in Azure Table Storage,
             meaning a storage breach would expose every account instantly.
        """
        entity = {
            'PartitionKey': role,
            'RowKey':       username,
            'username':     username,
            'password':     generate_password_hash(password),  # FIX: hashed
            'email':        email,
            'role':         role,
            'status':       'pending',
            'login_count':  0,
            'last_login':   '',
            'created_at':   datetime.now().isoformat(),
        }
        table_client = self.table_service.get_table_client(self.table_name)
        table_client.create_entity(entity)
        return entity

    def verify_password(self, user: dict, raw_password: str) -> bool:
        """
        Verify a raw password against the stored hash.

        FIX: Centralises password verification so all callers use secure
             comparison. Works for both newly hashed passwords and, as a
             safety net, legacy plain-text passwords that may exist in the
             table from before this fix.
        """
        stored = user.get('password', '')
        # Detect legacy plain-text (werkzeug hashes start with 'pbkdf2:')
        if stored.startswith('pbkdf2:') or stored.startswith('scrypt:'):
            return check_password_hash(stored, raw_password)
        # Legacy plain-text fallback — accepts but logs a warning
        logger.warning(
            f"User '{user.get('username')}' has an unhashed password. "
            "Please re-save this account to upgrade to a hashed password."
        )
        return stored == raw_password

    def get_by_username(self, username):
        try:
            table_client = self.table_service.get_table_client(self.table_name)
            for partition in ['hr', 'user', 'admin']:
                try:
                    entity = table_client.get_entity(
                        partition_key=partition, row_key=username
                    )
                    return dict(entity)
                except Exception:
                    continue
            return None
        except Exception:
            return None

    def exists(self, username):
        return self.get_by_username(username) is not None

    def update_status(self, username, status):
        user = self.get_by_username(username)
        if user:
            table_client = self.table_service.get_table_client(self.table_name)
            user['status'] = status
            table_client.update_entity(user, mode='replace')
            return user
        return None

    def update_login(self, username):
        user = self.get_by_username(username)
        if user:
            table_client = self.table_service.get_table_client(self.table_name)
            user['login_count'] = user.get('login_count', 0) + 1
            user['last_login']  = datetime.now().isoformat()
            table_client.update_entity(user, mode='replace')
            return user
        return None

    def get_all_hr(self):
        table_client = self.table_service.get_table_client(self.table_name)
        users = []
        try:
            entities = table_client.query_entities("PartitionKey eq 'hr'")
            for entity in entities:
                users.append(dict(entity))
        except Exception:
            pass
        return users

    def delete(self, username):
        try:
            user = self.get_by_username(username)
            if user:
                table_client = self.table_service.get_table_client(self.table_name)
                table_client.delete_entity(
                    partition_key=user['PartitionKey'], row_key=username
                )
                return True
        except Exception:
            return False
