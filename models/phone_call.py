import re
from datetime import timedelta

from odoo import api, fields, models

# Digits compared from the end to tell whether two numbers are the same one, because each
# may come with or without its country code or the prefix to dial out. Fewer than the
# minimum are not enough to be sure: a shorter number, such as an extension, is compared whole.
MIN_SHARED_DIGITS = 7
MAX_SHARED_DIGITS = 10


def _get_digits(number):
    return re.sub(r"\D", "", number).lstrip("0")


class PhoneCall(models.Model):
    _name = "phone.call"
    _description = "Phone Call"
    _order = "start_date desc, id desc"
    _rec_name = "number"

    user_id = fields.Many2one(
        "res.users",
        string="User",
        required=True,
        index=True,
        ondelete="cascade",
        default=lambda self: self.env.user,
        help="User whose webphone made or received the call.",
    )
    direction = fields.Selection(
        [("incoming", "Incoming"), ("outgoing", "Outgoing")],
        string="Direction",
        required=True,
    )
    number = fields.Char(
        string="Number",
        required=True,
        help="Number dialled or, in an incoming call, the one the PBX reported.",
    )
    caller_name = fields.Char(
        string="Caller Name",
        help="Name that the PBX reported for an incoming call.",
    )
    partner_id = fields.Many2one(
        "res.partner",
        string="Contact",
        index="btree_not_null",
        ondelete="set null",
        help="Contact that had this number when the call took place.",
    )
    outcome = fields.Selection(
        [
            ("answered", "Answered"),
            ("missed", "Missed"),
            ("declined", "Declined"),
            ("elsewhere", "Answered elsewhere"),
            ("no_answer", "No answer"),
            ("busy", "Busy"),
            ("failed", "Failed"),
        ],
        string="Result",
        required=True,
    )
    start_date = fields.Datetime(string="Date", required=True, index=True)
    duration = fields.Float(
        string="Duration",
        help="Time talking, in hours. Ringing time is not included.",
    )
    sip_call_id = fields.Char(
        string="SIP Call-ID",
        required=True,
        help="Identifier of the call in the PBX, to find it in its records.",
    )

    _user_sip_call_id_unique = models.Constraint(
        "unique(user_id, sip_call_id)",
        "This call is already in the history.",
    )

    @api.model
    def _add_webphone_calls(self, finished):
        """Add to the history the calls that the current user's webphone has finished.

        The webphone sends a call again until it knows that it got here, so the ones
        already added are skipped. It gives times as seconds elapsed, since the clock of
        its computer may be wrong.
        """
        finished = {call["sip_call_id"]: call for call in finished}
        known = self.search(
            [("user_id", "=", self.env.uid), ("sip_call_id", "in", list(finished))]
        )
        for sip_call_id in known.mapped("sip_call_id"):
            del finished[sip_call_id]
        now = fields.Datetime.now()
        self.create(
            [
                {
                    "direction": call["direction"],
                    "number": call["number"],
                    "caller_name": call["name"],
                    "partner_id": self._find_partner(call["number"]).id,
                    "outcome": call["outcome"],
                    "start_date": now - timedelta(seconds=call["seconds_ago"]),
                    "duration": call["seconds"] / 3600,
                    "sip_call_id": sip_call_id,
                }
                for sip_call_id, call in finished.items()
            ]
        )

    @api.model
    def _get_recent_webphone_calls(self, limit=20):
        """Return the current user's latest calls as the webphone shows them."""
        outcomes = dict(self._fields["outcome"]._description_selection(self.env))
        return [
            {
                "id": call.id,
                "direction": call.direction,
                "number": call.number,
                # The contact may have been closed to this user since then.
                "name": call.partner_id.sudo().display_name or call.caller_name or call.number,
                "outcome": call.outcome,
                "outcome_label": outcomes[call.outcome],
                "seconds": round(call.duration * 3600),
                "date": call.start_date,
            }
            for call in self.search([("user_id", "=", self.env.uid)], limit=limit)
        ]

    @api.model
    def _get_webphone_contact(self, number):
        """Return the contact that a number belongs to as the webphone shows it, or None."""
        self.check_access("read")  # as with the history, not for portal users
        partner = self._find_partner(number)
        return {"id": partner.id, "name": partner.display_name} if partner else None

    @api.model
    def _find_partner(self, number):
        """Return the contact that a number belongs to, or none."""
        # In sudo because the accounts hold passwords and only managers can read them.
        account = self.env["phone.sip.account"].sudo().search([("extension", "=", number)])
        if account:
            return account.user_id.partner_id.sudo(False)
        partners = self.env["res.partner"]
        # A company shares its number with its people, and there is no telling who called.
        order = "is_company desc, id"
        digits = _get_digits(number)
        if not digits:
            return partners
        if len(digits) < MIN_SHARED_DIGITS:
            return partners.search([("phone", "=", number)], order=order, limit=1)
        # Whatever separates the digits in the contact. What this lets through is checked below.
        pattern = "%".join(["", *digits[-MIN_SHARED_DIGITS:], ""])
        shared_digits = {}
        for partner in partners.search([("phone", "=like", pattern)], order=order):
            # The field may hold one number, or several, or an extension after the number.
            for phone in (partner.phone, *re.split(r"[^\d\s()+.–—-]+", partner.phone)):
                other = _get_digits(phone)
                shared = min(len(digits), len(other), MAX_SHARED_DIGITS)
                if shared >= MIN_SHARED_DIGITS and digits[-shared:] == other[-shared:]:
                    shared_digits[partner] = max(shared, shared_digits.get(partner, 0))
        return max(shared_digits, key=shared_digits.get, default=partners)
