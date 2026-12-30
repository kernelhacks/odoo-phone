from odoo import fields
from odoo.exceptions import AccessError
from odoo.tests import (
    HttpCase,
    JsonRpcException,
    TransactionCase,
    new_test_user,
    tagged,
)


def finished_call(**values):
    """A call as the webphone sends it once it ends."""
    return {
        "sip_call_id": "call-1",
        "direction": "incoming",
        "number": "3055550123",
        "name": "",
        "outcome": "answered",
        "seconds": 65,
        "seconds_ago": 300,
        **values,
    }


@tagged("post_install", "-at_install")
class TestCallHistoryFromWebphone(HttpCase):
    """What the webphone sends when its calls end."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.employee = new_test_user(cls.env, "call_employee", groups="base.group_user")
        new_test_user(cls.env, "call_portal", groups="base.group_portal")

    def _send(self, *finished):
        return self.make_jsonrpc_request("/phone/webphone/calls", {"finished": finished})

    def test_call_is_added(self):
        contact = self.env["res.partner"].create({"name": "ACME", "phone": "+1 305-555-0123"})
        self.authenticate("call_employee", "call_employee")
        (shown,) = self._send(finished_call(name="ACME INC"))
        call = self.env["phone.call"].browse(shown["id"])
        self.assertEqual(call.user_id, self.employee)
        self.assertEqual(call.partner_id, contact)
        self.assertEqual(call.caller_name, "ACME INC")
        age = (fields.Datetime.now() - call.start_date).total_seconds()
        self.assertAlmostEqual(age, 300, delta=30)
        self.assertAlmostEqual(call.duration, 65 / 3600)
        self.assertEqual(
            (shown["name"], shown["number"], shown["outcome_label"], shown["seconds"]),
            ("ACME", "3055550123", "Answered", 65),
        )

    def test_call_sent_again_is_added_once(self):
        self.authenticate("call_employee", "call_employee")
        self._send(finished_call())
        shown = self._send(
            finished_call(), finished_call(sip_call_id="call-2", outcome="missed", seconds_ago=5)
        )
        self.assertEqual([call["outcome"] for call in shown], ["missed", "answered"])
        self.assertEqual(self.env["phone.call"].search_count([("user_id", "=", self.employee.id)]), 2)

    def test_portal_users_have_no_history(self):
        self.authenticate("call_portal", "call_portal")
        for finished in ([], [finished_call()]):
            with self.assertRaisesRegex(JsonRpcException, "AccessError"):
                self._send(*finished)


@tagged("post_install", "-at_install")
class TestIncomingCaller(HttpCase):
    """What the webphone asks for when a call comes in."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.contact = cls.env["res.partner"].create({"name": "ACME", "phone": "+1 305-555-0123"})

    def _ask(self, login, group, number="13055550123"):
        new_test_user(self.env, login, groups=group)
        self.authenticate(login, login)
        return self.make_jsonrpc_request("/phone/webphone/contact", {"number": number})

    def test_contact_who_is_calling(self):
        found = self._ask("call_employee", "base.group_user")
        self.assertEqual(found, {"id": self.contact.id, "name": "ACME"})
        for number in ("13055550124", "anonymous"):
            with self.subTest(number=number):
                self.assertIsNone(
                    self.make_jsonrpc_request("/phone/webphone/contact", {"number": number})
                )

    def test_only_the_contacts_the_user_can_see(self):
        self.contact.company_id = self.env["res.company"].create({"name": "Another company"})
        self.assertIsNone(self._ask("call_employee", "base.group_user"))

    def test_not_for_portal_users(self):
        with self.assertRaisesRegex(JsonRpcException, "AccessError"):
            self._ask("call_portal", "base.group_portal")


@tagged("post_install", "-at_install")
class TestCallHistory(TransactionCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.employee = new_test_user(cls.env, "call_employee", groups="base.group_user")
        cls.colleague = new_test_user(cls.env, "call_colleague", groups="base.group_user")
        cls.manager = new_test_user(
            cls.env, "call_manager", groups="base.group_user,phone.group_phone_manager"
        )

    def test_who_can_do_what(self):
        self.env["phone.call"].with_user(self.employee)._add_webphone_calls([finished_call()])
        call = self.env["phone.call"].search([("user_id", "=", self.employee.id)])
        self.assertEqual(call.with_user(self.employee).number, "3055550123")
        self.assertEqual(call.with_user(self.manager).number, "3055550123")
        self.assertFalse(self.env["phone.call"].with_user(self.colleague).search([]))
        self.assertFalse(
            self.env["phone.call"].with_user(self.manager)._get_recent_webphone_calls(),
            "The webphone shows each user only their own calls, managers included.",
        )
        forbidden = {
            "a colleague reads it": lambda: call.with_user(self.colleague).read(["number"]),
            "its user changes it": lambda: call.with_user(self.employee).write({"number": "1"}),
            "its user deletes it": lambda: call.with_user(self.employee).unlink(),
            "a manager changes it": lambda: call.with_user(self.manager).write({"number": "1"}),
            "a manager invents one": lambda: call.with_user(self.manager).copy({"sip_call_id": "x"}),
        }
        for what, action in forbidden.items():
            with self.subTest(what), self.assertRaises(AccessError):
                action()
        call.with_user(self.manager).unlink()
        self.assertFalse(call.exists())

    def test_contact_of_a_number(self):
        find = self.env["phone.call"].with_user(self.employee)._find_partner
        for phone, number, expected in (
            ("+1 202-555-0171", "2025550171", True),
            ("(202) 555-0171", "+12025550171", True),
            ("202.555.0171", "912025550171", True),  # with the 9 to dial out
            ("+44 20 7946 0171", "02079460171", True),
            ("202-555-0999 / 202-555-0171", "2025550171", True),
            ("202-555-0171 / 202-555-0999", "2025550171", True),
            ("202-555-0171 ext. 12", "2025550171", True),
            ("030/9460171", "0309460171", True),
            ("202-555-0171", "2025550172", False),
            ("202-555-0171", "7865550171", False),
            ("555-01", "55501", False),  # too short to be sure
            ("test-205", "test-205", True),  # an extension without a user in Odoo
            ("202-555-0205", "test-205", False),
            ("202-555-0171 ext. 205", "test-205", False),  # it may be of another company
            ("202-555-0171", "anonymous", False),
            (False, "anonymous", False),
            (False, "", False),
        ):
            contact = self.env["res.partner"].create({"name": "Contact", "phone": phone})
            with self.subTest(phone=phone, number=number):
                self.assertEqual(find(number), contact if expected else contact.browse())
            contact.unlink()

    def test_contact_when_several_match(self):
        create = self.env["res.partner"].create
        create({"name": "Without area code", "phone": "555-0171"})
        person = create({"name": "Person", "phone": "202-555-0171"})
        find = self.env["phone.call"]._find_partner
        self.assertEqual(find("12025550171"), person, "The one with more digits in common wins.")
        company = create({"name": "Company", "phone": "202-555-0171", "is_company": True})
        self.assertEqual(find("12025550171"), company)
        create({"name": "Person in the office", "phone": "test-205"})
        office = create({"name": "Office", "phone": "test-205", "is_company": True})
        self.assertEqual(find("test-205"), office)

    def test_contact_of_an_extension(self):
        self.env["phone.sip.account"].create(
            {
                "user_id": self.colleague.id,
                "extension": "test-9002",
                "auth_username": "test-9002",
                "auth_password": "secret",
                "sip_domain": "pbx.example.com",
                "sip_websocket_uri": "wss://pbx.example.com:8089/ws",
            }
        )
        find = self.env["phone.call"].with_user(self.employee)._find_partner
        self.assertEqual(find("test-9002"), self.colleague.partner_id)
        self.assertFalse(find("test-9003"))
