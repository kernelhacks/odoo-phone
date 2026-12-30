/** @odoo-module **/

import { Component, onMounted, onWillUnmount, useEffect, useRef, useState } from "@odoo/owl";
import { deserializeDateTime } from "@web/core/l10n/dates";
import { user } from "@web/core/user";
import { useService } from "@web/core/utils/hooks";

import { getDistances, useMovable } from "./movable_hook";

const DTMF_FREQUENCIES = {
    "1": [697, 1209],
    "2": [697, 1336],
    "3": [697, 1477],
    "4": [770, 1209],
    "5": [770, 1336],
    "6": [770, 1477],
    "7": [852, 1209],
    "8": [852, 1336],
    "9": [852, 1477],
    "*": [941, 1209],
    "0": [941, 1336],
    "#": [941, 1477],
};

const RINGBACK_FREQUENCIES = [440, 480];
const RINGBACK_ON_SECONDS = 2;
const RINGBACK_OFF_SECONDS = 4;

const CORNER = { end: 24, bottom: 24 };
const BANNER_GAP = 12; // between the phone and the notice of an incoming call

export class WebphonePanel extends Component {
    static props = {
        floating: { type: Boolean, optional: true },
    };
    static template = "phone.WebphonePanel";

    setup() {
        this.action = useService("action");
        this.webphone = useService("webphone");
        this.state = useState(this.webphone.state);
        this.remoteAudio = useRef("remoteAudio");
        this.conferenceAudio = useRef("conferenceAudio");
        this.incomingAudio = useRef("incomingAudio");
        this.wrapperRef = useRef("wrapper");
        this.bannerRef = useRef("incomingBanner");
        this.isIncomingAudioPlaying = false;
        this.ringback = null;
        this.toneContext = null;
        this.toneMasterGain = null;
        onMounted(() => {
            // The panel of the Webphone screen goes away with it and would leave the call
            // without sound. The floating one is always there.
            if (this.props.floating !== false) {
                this.webphone.setAudioElements(this.remoteAudio.el, this.conferenceAudio.el);
            }
        });
        // The panel of the Webphone screen is part of the page.
        if (this.props.floating !== false) {
            const ui = useService("ui");
            const storageKey = `phone.webphone.${user.userId}.position`;
            useMovable({
                ref: this.wrapperRef,
                elements: ".o_webphone_wrapper--floating",
                handle: ".o_webphone_panel__header",
                anchor: ".o_webphone_panel",
                storageKey,
                getDefaultSpot: () => CORNER,
                onMoved: () => updateBanner(),
            });
            // After the phone, because its place may depend on it.
            const updateBanner = useMovable({
                ref: this.bannerRef,
                elements: ".o_webphone_banner",
                ignore: ".o_webphone_banner__actions",
                storageKey: `${storageKey}.incoming`,
                getDefaultSpot: (banner) => this.getBannerSpot(banner),
            });
            // In a small window the history takes the place of the buttons of the call.
            useEffect(
                (inCall) => {
                    if (inCall && ui.isSmall && this.state.historyPanelOpen) {
                        this.webphone.toggleHistoryPanel();
                    }
                },
                () => [this.state.callStatus !== "idle"]
            );
        }
        useEffect(
            () => {
                if (this.state.incomingRinging) {
                    this.playIncomingTone();
                } else {
                    this.stopIncomingTone();
                }
            },
            () => [this.state.incomingRinging]
        );
        useEffect(
            () => {
                if (this.state.outgoingRinging) {
                    this.startRingbackTone();
                } else {
                    this.stopRingbackTone();
                }
            },
            () => [this.state.outgoingRinging]
        );
        onWillUnmount(() => {
            this.stopIncomingTone();
            this.stopRingbackTone();
            this.teardownToneContext();
        });
    }

    async onTogglePanel(ev) {
        ev?.preventDefault();
        ev?.stopPropagation();
        await this.webphone.togglePanel();
    }

    async onPlaceCall(ev) {
        ev.preventDefault();
        await this.webphone.placeCall();
    }

    async onCallNumber(number) {
        await this.webphone.callNumber(number);
    }

    async onAcceptIncoming() {
        await this.webphone.acceptIncoming();
    }

    onRejectIncoming() {
        this.webphone.rejectIncoming();
    }

    onHangup() {
        this.webphone.hangup();
    }

    onTransferCall() {
        this.webphone.transferCall();
    }

    onToggleHold() {
        this.webphone.toggleHold();
    }

    onToggleMute() {
        this.webphone.toggleMute();
    }

    onToggleHistoryPanel() {
        this.webphone.toggleHistoryPanel();
    }

    onOpenHistory() {
        this.action.doAction("phone.action_phone_call");
    }

    onOpenContact({ contactId }) {
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "res.partner",
            res_id: contactId,
            views: [[false, "form"]],
        });
    }

    onStartConference() {
        this.webphone.startConference();
    }

    onEndConference() {
        this.webphone.endConference();
    }

    onStartAttendedTransfer() {
        this.webphone.startAttendedTransfer();
    }

    onCompleteAttendedTransfer() {
        this.webphone.completeAttendedTransfer();
    }

    onCancelAttendedTransfer() {
        this.webphone.cancelAttendedTransfer();
    }

    onDialInput(ev) {
        this.webphone.updateDialNumber(ev.target.value);
    }

    async onAddDigit(digit) {
        this.playDtmfTone(digit);
        await this.webphone.sendDtmf(digit);
        this.webphone.appendDigit(digit);
    }

    onBackspace() {
        this.webphone.backspaceDigit();
    }

    closePanel(ev) {
        ev?.preventDefault();
        ev?.stopPropagation();
        this.webphone.closePanel();
    }

    toggleMinimize(ev) {
        ev?.preventDefault();
        ev?.stopPropagation();
        this.webphone.toggleMinimized();
    }

    // Where the notice of an incoming call goes until the user moves it: next to the phone if
    // it is open, so as not to cover its buttons, and otherwise in the corner.
    getBannerSpot(banner) {
        const phone = this.wrapperRef.el;
        if (!phone) {
            return CORNER;
        }
        const { end, top, bottom } = getDistances(phone);
        const needed = banner.offsetHeight + 2 * BANNER_GAP;
        return top < needed && bottom >= needed
            ? { end, top: top + phone.offsetHeight + BANNER_GAP }
            : { end, bottom: bottom + phone.offsetHeight + BANNER_GAP };
    }

    formatCallDuration(seconds) {
        const totalSeconds = Math.max(0, Math.floor(seconds || 0));
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60)
            .toString()
            .padStart(2, "0");
        const secs = (totalSeconds % 60).toString().padStart(2, "0");
        if (hours) {
            return `${hours}:${minutes}:${secs}`;
        }
        return `${minutes}:${secs}`;
    }

    formatHistoryTimestamp(value) {
        const { DateTime } = luxon;
        const date = deserializeDateTime(value);
        const isToday = date.hasSame(DateTime.now(), "day");
        return date.toLocaleString(isToday ? DateTime.TIME_SIMPLE : DateTime.DATETIME_SHORT);
    }

    canCallBack({ number }) {
        // Callers who hide their number come as "anonymous" or something of the kind.
        return this.state.callStatus === "idle" && /\d/.test(number);
    }

    getHistoryIcon({ direction, outcome }) {
        const arrow = direction === "incoming" ? "fa-arrow-down" : "fa-arrow-up";
        const color = { answered: "text-success", missed: "text-danger" }[outcome] || "text-muted";
        return `fa ${arrow} ${color}`;
    }

    getCallDirectionIcon(direction) {
        switch (direction) {
            case "outgoing":
                return "fa fa-arrow-up text-danger";
            case "incoming":
                return "fa fa-arrow-down text-success";
            case "transfer":
                return "fa fa-exchange-alt text-warning";
            default:
                return "fa fa-circle text-muted";
        }
    }

    getCallDirectionLabel(direction) {
        if (!direction || direction === "idle") {
            return "Idle";
        }
        return direction.charAt(0).toUpperCase() + direction.slice(1);
    }

    playIncomingTone() {
        const audio = this.incomingAudio.el;
        if (!audio || this.isIncomingAudioPlaying) {
            return;
        }
        audio.currentTime = 0;
        const playPromise = audio.play();
        this.isIncomingAudioPlaying = true;
        if (playPromise?.catch) {
            playPromise.catch(() => {
                this.isIncomingAudioPlaying = false;
            });
        }
    }

    stopIncomingTone() {
        const audio = this.incomingAudio.el;
        if (!audio) {
            this.isIncomingAudioPlaying = false;
            return;
        }
        audio.pause();
        audio.currentTime = 0;
        this.isIncomingAudioPlaying = false;
    }

    ensureToneContext() {
        if (typeof window === "undefined") {
            return null;
        }
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) {
            return null;
        }
        if (!this.toneContext) {
            this.toneContext = new AudioContextClass();
            this.toneMasterGain = this.toneContext.createGain();
            this.toneMasterGain.gain.value = 0.4;
            this.toneMasterGain.connect(this.toneContext.destination);
        }
        if (this.toneContext.state === "suspended") {
            this.toneContext.resume();
        }
        return this.toneContext;
    }

    playDtmfTone(digit) {
        const freqs = DTMF_FREQUENCIES[digit];
        if (!freqs?.length) {
            return;
        }
        const ctx = this.ensureToneContext();
        if (!ctx || !this.toneMasterGain) {
            return;
        }
        const now = ctx.currentTime;
        const gainNode = ctx.createGain();
        gainNode.gain.setValueAtTime(0, now);
        gainNode.gain.linearRampToValueAtTime(0.3, now + 0.01);
        gainNode.gain.setTargetAtTime(0.0, now + 0.18, 0.05);
        gainNode.connect(this.toneMasterGain);
        freqs.forEach((freq) => {
            const osc = ctx.createOscillator();
            osc.type = "sine";
            osc.frequency.setValueAtTime(freq, now);
            osc.connect(gainNode);
            osc.start(now);
            osc.stop(now + 0.25);
            osc.onended = () => {
                osc.disconnect();
            };
        });
        if (typeof window !== "undefined") {
            window.setTimeout(() => {
                gainNode.disconnect();
            }, 300);
        }
    }

    // Standard North American ringback: 440 Hz + 480 Hz, two seconds on and
    // four off. Only used when the network sends no early media of its own.
    startRingbackTone() {
        if (this.ringback) {
            return;
        }
        const ctx = this.ensureToneContext();
        if (!ctx || !this.toneMasterGain) {
            return;
        }
        const gainNode = ctx.createGain();
        gainNode.gain.value = 0;
        gainNode.connect(this.toneMasterGain);
        const oscillators = RINGBACK_FREQUENCIES.map((freq) => {
            const osc = ctx.createOscillator();
            osc.type = "sine";
            osc.frequency.setValueAtTime(freq, ctx.currentTime);
            osc.connect(gainNode);
            osc.start();
            return osc;
        });
        const burst = () => {
            const now = ctx.currentTime;
            gainNode.gain.cancelScheduledValues(now);
            gainNode.gain.setValueAtTime(0, now);
            gainNode.gain.linearRampToValueAtTime(0.22, now + 0.05);
            gainNode.gain.setValueAtTime(0.22, now + RINGBACK_ON_SECONDS - 0.05);
            gainNode.gain.linearRampToValueAtTime(0, now + RINGBACK_ON_SECONDS);
        };
        burst();
        const cadenceMs = (RINGBACK_ON_SECONDS + RINGBACK_OFF_SECONDS) * 1000;
        this.ringback = {
            gainNode,
            oscillators,
            intervalId: window.setInterval(burst, cadenceMs),
        };
    }

    stopRingbackTone() {
        if (!this.ringback) {
            return;
        }
        const { gainNode, oscillators, intervalId } = this.ringback;
        this.ringback = null;
        window.clearInterval(intervalId);
        try {
            const now = this.toneContext?.currentTime ?? 0;
            gainNode.gain.cancelScheduledValues(now);
            gainNode.gain.setValueAtTime(0, now);
        } catch (error) {
            // The audio context may already be closed; nothing left to silence.
        }
        oscillators.forEach((osc) => {
            try {
                osc.stop();
            } catch (error) {
                // Already stopped.
            }
            osc.disconnect();
        });
        gainNode.disconnect();
    }

    teardownToneContext() {
        if (this.toneContext) {
            this.toneContext.close?.();
            this.toneContext = null;
            this.toneMasterGain = null;
        }
    }
}
