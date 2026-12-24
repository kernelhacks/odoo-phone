from odoo.tests import HttpCase, JsonRpcException, new_test_user, tagged


@tagged("post_install", "-at_install")
class TestWebphoneConfig(HttpCase):
    """SIP credentials may only reach the user they belong to."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.owner = new_test_user(cls.env, "sip_owner", groups="base.group_user")
        new_test_user(cls.env, "sip_employee", groups="base.group_user")
        new_test_user(cls.env, "sip_portal", groups="base.group_portal")
        cls.account = cls.env["phone.sip.account"].create(
            {
                "user_id": cls.owner.id,
                "extension": "test-9001",
                "auth_username": "test-9001",
                "auth_password": "owner-sip-secret",
                "sip_domain": "pbx.example.com",
                "sip_websocket_uri": "wss://pbx.example.com:8089/ws",
                "turn_password": "owner-turn-secret",
            }
        )

    def _call_kw(self, record, method):
        return self.make_jsonrpc_request(
            "/web/dataset/call_kw",
            {"model": record._name, "method": method, "args": [record.ids], "kwargs": {}},
        )

    def test_owner_gets_own_credentials(self):
        self.authenticate("sip_owner", "sip_owner")
        config = self.make_jsonrpc_request("/phone/webphone/config")
        self.assertTrue(config["has_account"])
        self.assertEqual(config["account"]["auth_password"], "owner-sip-secret")
        self.assertEqual(config["account"]["turn_password"], "owner-turn-secret")

    def test_nobody_else_gets_them(self):
        calls = [
            # The public name that used to hand them out to any logged-in user.
            (self.owner, "get_my_webphone_config"),
            (self.owner, "_get_my_webphone_config"),
            (self.owner, "_get_primary_sip_account"),
            (self.account, "to_webphone_payload"),
            (self.account, "read"),
        ]
        for login in ("sip_employee", "sip_portal"):
            self.authenticate(login, login)
            config = self.make_jsonrpc_request("/phone/webphone/config")
            self.assertEqual(config, {"has_account": False, "account": {}})
            for record, method in calls:
                with (
                    self.subTest(login=login, model=record._name, method=method),
                    self.assertRaisesRegex(
                        JsonRpcException, "AccessError|AttributeError"
                    ),
                ):
                    self._call_kw(record, method)
