from odoo import api, fields, models


class ResUsers(models.Model):
    _inherit = "res.users"

    sip_account_ids = fields.One2many(
        "phone.sip.account",
        "user_id",
        string="SIP Accounts",
        help="SIP/WebRTC accounts linked to this user.",
    )
    sip_extension = fields.Char(
        string="Primary SIP Extension",
        compute="_compute_sip_extension",
        help="Shortcut to the enabled SIP extension used by the webphone.",
        store=False,
    )

    @api.depends("sip_account_ids", "sip_account_ids.enabled", "sip_account_ids.extension")
    def _compute_sip_extension(self):
        for user in self:
            account = user._get_primary_sip_account()
            user.sip_extension = account.extension if account else False

    def _get_primary_sip_account(self):
        self.ensure_one()
        accounts = self.sudo().sip_account_ids
        enabled = accounts.filtered("enabled")
        return (enabled or accounts)[:1]

    def _get_my_webphone_config(self):
        """Return the SIP payload for the web client, credentials included.

        Private on purpose: the account is read in sudo, so under a public name
        any logged-in user, portal included, could call this over RPC on someone
        else's id and get their passwords. Expose it only for ``env.user``.
        """
        self.ensure_one()
        account = self._get_primary_sip_account()
        if not account or not account.enabled:
            return {
                "has_account": False,
                "account": {},
            }
        payload = account.to_webphone_payload()
        payload.update(
            {
                "user_display_name": self.display_name,
                "email": self.email or "",
            }
        )
        return {
            "has_account": True,
            "account": payload,
        }
