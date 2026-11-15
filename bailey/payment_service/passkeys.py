"""Real WebAuthn verification; atomically binds approval to immutable demo terms."""
import json
import secrets
import time
import uuid
from webauthn import (generate_registration_options, generate_authentication_options,
                      verify_registration_response, verify_authentication_response,
                      options_to_json, base64url_to_bytes)
from webauthn.helpers import bytes_to_base64url
from webauthn.helpers.structs import (AuthenticatorSelectionCriteria,
    UserVerificationRequirement, ResidentKeyRequirement, PublicKeyCredentialDescriptor)
from .engine import digest


class Passkeys:
    def __init__(self, engine, origin):
        from urllib.parse import urlsplit
        parsed = urlsplit(origin)
        if parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname == 'localhost' and parsed.port is not None):
            raise ValueError('HTTPS origin required')
        if parsed.path or parsed.query or parsed.fragment or parsed.username:
            raise ValueError('Origin must be a bare origin')
        self.engine, self.origin, self.rp = engine, origin, parsed.hostname

    def options(self, user, kind, proposal=None):
        if kind not in ('register', 'login', 'approve'):
            raise ValueError('Unknown passkey ceremony')
        now = int(time.time())
        with self.engine.db() as db:
            db.execute('BEGIN IMMEDIATE')
            credentials = db.execute('SELECT id FROM credentials WHERE user_id=?',(user,)).fetchall()
            if not db.execute('SELECT 1 FROM users WHERE id=?',(user,)).fetchone():
                raise ValueError('Tester unavailable')
            body_hash = None
            if kind == 'register':
                if credentials:
                    raise ValueError('Already enrolled; passkey replacement requires operator recovery')
                options = generate_registration_options(
                    rp_id=self.rp, rp_name='Bailey test lab', user_id=user.encode(), user_name=user,
                    authenticator_selection=AuthenticatorSelectionCriteria(
                        user_verification=UserVerificationRequirement.REQUIRED,
                        resident_key=ResidentKeyRequirement.REQUIRED))
            else:
                if not credentials:
                    raise ValueError('Enroll a passkey first')
                options = generate_authentication_options(
                    rp_id=self.rp, user_verification=UserVerificationRequirement.REQUIRED,
                    allow_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(r['id'])) for r in credentials])
                if kind == 'approve':
                    row = db.execute("SELECT * FROM proposals WHERE id=? AND user_id=? AND status='proposed' AND expires>?", (proposal,user,now)).fetchone()
                    if not row:
                        raise ValueError('Proposal unavailable or expired')
                    body_hash = row['hash']
            identifier = str(uuid.uuid4())
            db.execute('INSERT INTO challenges VALUES(?,?,?,?,?,?,?,0)',
                       (identifier,user,kind,proposal,options.challenge,body_hash,now+90))
            # Bound storage and prevent overlapping ceremonies for the same intent.
            db.execute('UPDATE challenges SET used=1 WHERE user_id=? AND kind=? AND id!=? AND (proposal_id IS ?)',(user,kind,identifier,proposal))
        return {'challenge_id': identifier, 'options': json.loads(options_to_json(options))}

    def verify(self, user, identifier, credential, expected_kind=None):
        now = int(time.time())
        with self.engine.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM challenges WHERE id=? AND user_id=? AND used=0 AND expires>?', (identifier,user,now)).fetchone()
            if not row:
                raise ValueError('Challenge expired or already consumed')
            if expected_kind is not None and row['kind'] not in expected_kind:
                raise ValueError('Wrong passkey ceremony')
            if row['kind'] == 'register':
                if db.execute('SELECT 1 FROM credentials WHERE user_id=?',(user,)).fetchone():
                    raise ValueError('Already enrolled')
                result = verify_registration_response(credential=credential,
                    expected_challenge=bytes(row['challenge']), expected_rp_id=self.rp,
                    expected_origin=self.origin, require_user_verification=True)
                db.execute('INSERT INTO credentials VALUES(?,?,?,?)',
                           (bytes_to_base64url(result.credential_id),user,result.credential_public_key,result.sign_count))
            else:
                key = db.execute('SELECT * FROM credentials WHERE id=? AND user_id=?',(credential.get('id'),user)).fetchone()
                if not key:
                    raise ValueError('Credential does not belong to this tester')
                result = verify_authentication_response(credential=credential,
                    expected_challenge=bytes(row['challenge']), expected_rp_id=self.rp,
                    expected_origin=self.origin, credential_public_key=bytes(key['public_key']),
                    credential_current_sign_count=key['counter'], require_user_verification=True)
                db.execute('UPDATE credentials SET counter=? WHERE id=?',(result.new_sign_count,key['id']))
                if row['kind'] == 'approve':
                    self.engine.settle_verified(db,user,row['proposal_id'],row['body_hash'],now)
            db.execute('UPDATE challenges SET used=1 WHERE id=?',(identifier,))
            # New session only after credential verification. Never return a signing key.
            session = secrets.token_urlsafe(32)
            db.execute('INSERT INTO sessions VALUES(?,?,?)',(digest(session),user,now+3600))
        return {'verified': True, 'kind':row['kind'], 'proposal_id':row['proposal_id'], 'session':session}
