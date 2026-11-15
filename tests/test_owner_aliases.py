import json
from pathlib import Path
import tempfile
import unittest
from bailey.profile import initialize, validate, owner_aliases, read_env
from bailey.upgrade_channel import migrate


class OwnerAliasTests(unittest.TestCase):
    def test_explicit_owner_alias_survives_migration_and_unknown_identity_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            home=Path(directory)/'home'
            initialize(home,'+2348000000000',stt='local')
            path=home/'bailey-owner-identities.json'
            path.write_text(json.dumps({'schema':1,'photon_email_aliases':['owner@example.com']}));path.chmod(0o600)
            migrate(home,'+2348000000000')
            validate(home)
            self.assertEqual(read_env(home/'.env')['PHOTON_ALLOWED_USERS'],'+2348000000000,owner@example.com')
            (home/'.env').write_text((home/'.env').read_text().replace('owner@example.com','stranger@example.com'))
            with self.assertRaises(ValueError):validate(home)
            path.chmod(0o644)
            with self.assertRaises(ValueError):owner_aliases(home)
