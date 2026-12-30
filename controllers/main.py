from odoo import http
from odoo.http import request


class PhoneWebphoneController(http.Controller):
    @http.route("/phone/webphone/config", type="jsonrpc", auth="user")
    def phone_webphone_config(self):
        user = request.env.user
        return user._get_my_webphone_config()

    @http.route("/phone/webphone/calls", type="jsonrpc", auth="user")
    def phone_webphone_calls(self, finished):
        """Add to the history the calls the webphone has finished and return the latest ones."""
        calls = request.env["phone.call"]
        calls._add_webphone_calls(finished)
        return calls._get_recent_webphone_calls()

    @http.route("/phone/webphone/contact", type="jsonrpc", auth="user")
    def phone_webphone_contact(self, number):
        """Tell the webphone which contact is calling from a number."""
        return request.env["phone.call"]._get_webphone_contact(number)
