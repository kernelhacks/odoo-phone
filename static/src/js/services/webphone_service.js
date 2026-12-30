/** @odoo-module **/

import { reactive } from "@odoo/owl";
import { browser } from "@web/core/browser/browser";
import { _t } from "@web/core/l10n/translation";
import { registry } from "@web/core/registry";
import { rpc as rpcRequest } from "@web/core/network/rpc";
import { user } from "@web/core/user";
import { session as webSession } from "@web/session";

const LOCAL_SIP_URL = "/phone/static/lib/sipjs/sip-0.21.2.min.js";

// Wait before trying to get the phone working again. It doubles with every failure.
const RETRY_MIN_DELAY = 1000;
const RETRY_MAX_DELAY = 30000;
// Much longer if the PBX refuses the password: PBXs block the address that insists with a
// wrong one, and the whole office usually shares it.
const RETRY_REFUSED_DELAY = 10 * 60 * 1000;

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Unable to load sip.js from ${src}`));
        document.body.appendChild(script);
    });
}

registry.category("services").add("webphone", {
    dependencies: ["notification"],
    start(env, { notification }) {
        const state = reactive({
            panelOpen: false,
            minimized: false,
            loading: false,
            needsHttps: !navigator.mediaDevices, // the browser only gives the microphone over it
            hasAccount: false,
            account: null,
            status: "offline",
            connectionError: null, // why the phone cannot receive calls right now
            callStatus: "idle",
            dialNumber: "",
            error: null,
            incomingRinging: false,
            incomingCall: null, // the one that is ringing or, if none is, the last one that did
            outgoingRinging: false,
            attendedActive: false,
            attendedReady: false,
            attendedNumber: "",
            attendedStatus: "idle",
            conferenceActive: false,
            holdActive: false,
            muted: false,
            callDuration: 0,
            callHistory: null, // the latest calls, once they have been read
            historyError: false,
            historyPanelOpen: false,
            callDirection: "idle", // 'incoming', 'outgoing', 'transfer', etc.
            activeCall: null,
            heldCall: null, // caller waiting on hold while another one is attended
        });

        const PHONE_NAME = `phone.webphone.${user.userId}`;
        const UNSENT_CALLS = `${PHONE_NAME}.calls.${webSession.db}`;
        let sipLibraryPromise = null;
        let initPromise = null;
        let userAgent = null;
        let registerer = null;
        let knownAddress = null; // the phone's own over this connection, or one already cancelled
        let currentSession = null;
        let pendingIncomingSession = null;
        let primaryAudioElement = null;
        let secondaryAudioElement = null;
        let attendedSession = null;
        let currentSessionOnHold = false;
        const localStreams = new Set();
        let localAudioMuted = false;
        let callTimerId = null;
        let callTimerStart = null;
        const openCalls = new Map(); // what will go into the history when each one ends
        let historyUpdate = Promise.resolve();
        let earlyMediaActive = false;
        let heldCall = null;
        let answering = false;
        let retryTimer = null;
        let failedAttempts = 0;
        let refused = false; // the PBX did not accept the password the last time

        const ensureSipLibrary = async () => {
            if (window.SIP) {
                return;
            }
            if (!sipLibraryPromise) {
                sipLibraryPromise = loadScript(LOCAL_SIP_URL);
            }
            await sipLibraryPromise;
            if (!window.SIP) {
                throw new Error("sip.js did not load correctly. Check your network connection.");
            }
        };

        const stopUserAgent = async () => {
            [...openCalls.keys()].forEach((session) => endCall(session));
            cancelRetry();
            clearAttendedState({ hangupSession: true, resumeMain: false });
            if (heldCall) {
                const { session } = heldCall;
                heldCall = null;
                state.heldCall = null;
                session.bye().catch((error) => console.warn("Error ending held call", error));
            }
            if (currentSession) {
                try {
                    if (typeof currentSession.bye === "function") {
                        currentSession.bye();
                    } else if (typeof currentSession.cancel === "function") {
                        currentSession.cancel();
                    } else if (typeof currentSession.dispose === "function") {
                        currentSession.dispose();
                    }
                } catch (error) {
                    console.warn("Error terminating SIP session", error);
                }
                currentSession = null;
            }
            if (pendingIncomingSession) {
                try {
                    pendingIncomingSession.reject?.();
                } catch (error) {
                    console.warn("Error rejecting pending session", error);
                }
                pendingIncomingSession = null;
                setIncomingRinging(false);
            }
            currentSessionOnHold = false;
            state.holdActive = false;
            state.outgoingRinging = false;
            earlyMediaActive = false;
            localStreams.clear();
            localAudioMuted = false;
            state.muted = false;
            stopCallTimer();
            state.activeCall = null;
            const agent = userAgent;
            userAgent = null;
            registerer = null;
            if (agent) {
                try {
                    await agent.stop(); // it unregisters too
                } catch (error) {
                    console.warn("Error stopping user agent", error);
                }
            }
        };

        const attachRemoteStream = (sdh, { target = "primary" } = {}) => {
            if (!sdh) {
                return;
            }
            const element = target === "secondary" ? secondaryAudioElement : primaryAudioElement;
            if (!element) {
                return;
            }
            const play = () => {
                const remoteStream = sdh.remoteMediaStream;
                if (remoteStream) {
                    element.srcObject = remoteStream;
                    element.play().catch(() => {});
                }
                updateLocalStream(sdh);
            };
            if (sdh.on) {
                sdh.on("addTrack", play);
            }
            play();
        };

        const updateLocalStream = (sdh) => {
            if (!sdh) {
                return;
            }
            if (sdh.localMediaStream) {
                localStreams.add(sdh.localMediaStream);
            }
            for (const stream of localStreams) {
                stream.getAudioTracks().forEach((track) => {
                    track.enabled = !localAudioMuted;
                });
            }
        };

        const unregisterSessionStream = (session) => {
            const stream = session?.sessionDescriptionHandler?.localMediaStream;
            if (stream && localStreams.has(stream)) {
                localStreams.delete(stream);
            }
        };

        // Keeps the microphone off a call until its audio is attached again.
        const silenceMicrophone = (session) => {
            const stream = session.sessionDescriptionHandler?.localMediaStream;
            stream?.getAudioTracks().forEach((track) => {
                track.enabled = false;
            });
            unregisterSessionStream(session);
        };

        const startCallTimer = (startedAt = Date.now()) => {
            if (callTimerId) {
                window.clearInterval(callTimerId);
            }
            callTimerStart = startedAt;
            state.callDuration = Math.floor((Date.now() - startedAt) / 1000);
            callTimerId = window.setInterval(() => {
                if (!callTimerStart) {
                    return;
                }
                state.callDuration = Math.floor((Date.now() - callTimerStart) / 1000);
            }, 1000);
        };

        const stopCallTimer = () => {
            if (callTimerId) {
                window.clearInterval(callTimerId);
                callTimerId = null;
            }
            callTimerStart = null;
            state.callDuration = 0;
        };

        const readUnsentCalls = () =>
            JSON.parse(browser.localStorage.getItem(UNSENT_CALLS) || "[]");

        const writeUnsentCalls = (calls) =>
            browser.localStorage.setItem(UNSENT_CALLS, JSON.stringify(calls));

        // Sends to Odoo the calls that it does not have yet and reads the latest ones. A call
        // stays in the browser until Odoo confirms it, so that none is lost if the page is
        // closed or Odoo does not answer: it goes with the next update.
        const updateHistory = () => {
            historyUpdate = historyUpdate.then(async () => {
                const unsent = readUnsentCalls();
                const finished = unsent.map(({ startedAt, ...call }) => ({
                    ...call,
                    seconds_ago: Math.round((Date.now() - startedAt) / 1000),
                }));
                try {
                    state.callHistory = await rpcRequest(
                        "/phone/webphone/calls",
                        { finished },
                        { silent: true }
                    );
                    state.historyError = false;
                } catch (error) {
                    console.warn("Error updating the call history", error);
                    state.historyError = true;
                    return;
                }
                const sent = unsent.map((call) => call.sip_call_id);
                writeUnsentCalls(readUnsentCalls().filter((call) => !sent.includes(call.sip_call_id)));
            });
            return historyUpdate;
        };

        const sendUnsentCalls = () => {
            if (readUnsentCalls().length) {
                updateHistory();
            }
        };

        // Follows a call from its start, to add it to the history when it ends.
        const trackCall = (session, direction, number, name = "") => {
            const { SessionState } = window.SIP;
            const call = { direction, number, name, startedAt: Date.now() };
            openCalls.set(session, call);
            session.stateChange.addListener((newState) => {
                if (newState === SessionState.Established) {
                    call.answeredAt = Date.now();
                } else if (newState === SessionState.Terminating) {
                    call.cancelled = true; // from here, unless it had been answered
                } else if (newState === SessionState.Terminated) {
                    // sip.js gives the reason right after this.
                    Promise.resolve().then(() => endCall(session));
                }
            });
            return call;
        };

        const endCall = (session, outcome) => {
            const call = openCalls.get(session);
            if (!call) {
                return; // already in the history
            }
            openCalls.delete(session);
            const { direction, number, name, startedAt, answeredAt } = call;
            const finished = {
                sip_call_id: session.request.callId,
                direction,
                number,
                name,
                outcome: outcome || getOutcome(call),
                seconds: answeredAt ? Math.round((Date.now() - answeredAt) / 1000) : 0,
                startedAt,
            };
            writeUnsentCalls([...readUnsentCalls(), finished]);
            updateHistory();
        };

        // Sends the request of an outgoing call and takes note of how the PBX answers it.
        const inviteAndTrack = (inviter, number, onProgress) => {
            const call = trackCall(inviter, "outgoing", number);
            return inviter.invite({
                requestDelegate: {
                    onProgress: (response) => {
                        call.rang ||= response.message.statusCode === 180;
                        onProgress?.(response);
                    },
                    onReject: ({ message: { statusCode } }) => {
                        call.statusCode = statusCode;
                    },
                },
            });
        };

        const setMuteState = (shouldMute) => {
            localAudioMuted = shouldMute;
            state.muted = shouldMute;
            for (const stream of localStreams) {
                stream.getAudioTracks().forEach((track) => {
                    track.enabled = !shouldMute;
                });
            }
        };

        const reattachCurrentSessionAudio = () => {
            if (currentSession?.sessionDescriptionHandler && !currentSessionOnHold) {
                attachRemoteStream(currentSession.sessionDescriptionHandler);
            }
        };

        // sip.js leaves in place an offer that the PBX refuses, and while it is there every
        // later attempt to hold or resume the call fails. This closes it with what had been
        // agreed before. It is not a rollback because, after one, Chrome never sends the
        // microphone again if the call was an incoming one.
        const discardOffer = async (session) => {
            const connection = session.sessionDescriptionHandler?.peerConnection;
            if (connection?.signalingState !== "have-local-offer") {
                return;
            }
            try {
                // The refused one may be on hold, which does not match what was agreed.
                await connection.setLocalDescription(await connection.createOffer());
                const { currentLocalDescription: ours, currentRemoteDescription: theirs } = connection;
                const role = ours.sdp.includes("a=setup:passive") ? "active" : "passive";
                await connection.setRemoteDescription({
                    type: "answer",
                    sdp: theirs.sdp.replace(/a=setup:actpass/g, `a=setup:${role}`),
                });
            } catch (error) {
                console.warn("Error discarding an offer refused by the PBX", error);
            }
        };

        // Tells the PBX how a call is now: whether it is on hold and also where this phone is,
        // because it sends what happens in a call over the connection this arrives through.
        const updateCall = async (session, onHold, offerOptions = {}) => {
            const { SessionState, Web } = window.SIP;
            const { transport } = session.userAgent;
            const connection = transport.ws;
            const onReject = async ({ message: { statusCode } }) => {
                await discardOffer(session);
                if (session.state !== SessionState.Established) {
                    return;
                }
                if (statusCode === 481) {
                    // The other person hung up, but the PBX had no way to say so.
                    if (session === currentSession) {
                        notification.add(
                            _t("The call ended while there was no connection to the PBX."),
                            { type: "info" }
                        );
                    }
                    session.bye();
                } else if (statusCode === 408) {
                    // No answer at all: it was lost with the previous connection or, if there
                    // has not been another one since, this one is dead.
                    if (transport.ws === connection) {
                        transport.disconnect().catch(() => {});
                    } else {
                        refreshCall(session);
                    }
                }
            };
            await session.invite({
                // Both are always given: otherwise sip.js repeats those of the previous time.
                sessionDescriptionHandlerModifiers: onHold ? [Web.holdModifier] : [],
                sessionDescriptionHandlerOptions: { offerOptions },
                requestDelegate: { onReject },
            });
        };

        // For after a reconnection. Without it the PBX has no way to tell that the other person
        // hung up, and here the call seems to go on, with the microphone on.
        const refreshCall = (session) => {
            if (session?.state !== window.SIP.SessionState.Established) {
                return;
            }
            const onHold =
                session === currentSession ? currentSessionOnHold : session === heldCall?.session;
            // If the audio was cut off too, look for another way through for it.
            const connection = session.sessionDescriptionHandler?.peerConnection;
            const iceRestart = ["disconnected", "failed"].includes(connection?.iceConnectionState);
            // sip.js refuses while it waits for the answer to an earlier update. That one was
            // lost with the previous connection, and when sip.js gives up on it this is repeated.
            updateCall(session, onHold, { iceRestart }).catch(() => {});
        };

        const setMainCallHold = async (shouldHold, { silent = false } = {}) => {
            if (!currentSession) {
                currentSessionOnHold = false;
                state.holdActive = false;
                return;
            }
            if (currentSessionOnHold === shouldHold) {
                state.holdActive = shouldHold;
                return;
            }
            if (typeof currentSession.invite !== "function") {
                if (!silent) {
                    notification.add(
                        _t("The current call cannot be renegotiated to manage hold state."),
                        { type: "danger" }
                    );
                }
                throw new Error("hold_not_supported");
            }
            const holdModifier = window.SIP?.Web?.holdModifier;
            if (shouldHold && !holdModifier) {
                if (!silent) {
                    notification.add(_t("Hold is not supported in this browser/webphone setup."), {
                        type: "danger",
                    });
                }
                throw new Error("hold_not_supported");
            }
            const session = currentSession;
            try {
                await updateCall(session, shouldHold);
                if (session !== currentSession) {
                    // It ended, or gave way to another call, in the meantime.
                    return;
                }
                currentSessionOnHold = shouldHold;
                state.holdActive = shouldHold;
                if (shouldHold) {
                    // The request has only been sent. The PBX may take a moment to
                    // apply it, or refuse it, and until then the caller would go on
                    // hearing what is said here.
                    silenceMicrophone(session);
                } else {
                    reattachCurrentSessionAudio();
                }
            } catch (error) {
                console.error("Error toggling hold state", error);
                if (!silent) {
                    notification.add(
                        shouldHold
                            ? _t("Unable to place the caller on hold.")
                            : _t("Unable to resume the held caller."),
                        { type: "danger" }
                    );
                }
                throw error;
            }
        };

        const terminateAttendedSession = () => {
            if (!attendedSession) {
                return;
            }
            try {
                const SessionState = window.SIP?.SessionState;
                const isEstablishing =
                    SessionState && attendedSession.state === SessionState.Establishing;
                if (typeof attendedSession.bye === "function" && !isEstablishing) {
                    attendedSession.bye();
                } else if (typeof attendedSession.cancel === "function" && isEstablishing) {
                    attendedSession.cancel();
                } else if (typeof attendedSession.dispose === "function") {
                    attendedSession.dispose();
                }
            } catch (error) {
                console.warn("Error terminating attended transfer session", error);
            }
        };

        const clearAttendedState = ({ hangupSession = false, resumeMain = true } = {}) => {
            const sessionToClear = attendedSession;
            if (hangupSession) {
                terminateAttendedSession();
            }
            attendedSession = null;
            state.attendedActive = false;
            state.attendedReady = false;
            state.attendedNumber = "";
            state.attendedStatus = "idle";
            state.conferenceActive = false;
            if (["attended_consult", "attended_ready", "conference"].includes(state.callStatus)) {
                state.callStatus = currentSession ? "in_call" : "idle";
            }
            if (resumeMain) {
                setMainCallHold(false, { silent: true }).catch(() => {});
            }
            unregisterSessionStream(sessionToClear);
            if (secondaryAudioElement) {
                secondaryAudioElement.srcObject = null;
            }
            reattachCurrentSessionAudio();
        };

        // A call only rings in the tab that has the phone, so the others point to it.
        const otherTabs = new BroadcastChannel(PHONE_NAME);
        let closeRingingNotice = null;
        otherTabs.onmessage = ({ data: caller }) => {
            closeRingingNotice?.();
            closeRingingNotice =
                caller &&
                notification.add(_t("Answer it in the Odoo tab that is ringing."), {
                    title: _t("Incoming call: %s", caller),
                    type: "info",
                    sticky: true,
                });
        };

        const setIncomingRinging = (ringing) => {
            state.incomingRinging = ringing;
            otherTabs.postMessage(ringing ? state.incomingCall.name : null);
        };

        // Shows a ringing call as the one being handled. Only for when there is no
        // other: the panel must keep describing, and controlling, a call in progress.
        const showIncomingAsCurrent = (callStatus) => {
            state.callStatus = callStatus;
            state.callDirection = "incoming";
            state.activeCall = state.incomingCall;
        };

        // The PBX says the number and sometimes a name. If the number belongs to a contact, this
        // shows that one instead, wherever the call is by then: ringing, answered or on hold.
        const findContact = async (call) => {
            let contact = null;
            try {
                contact = await rpcRequest(
                    "/phone/webphone/contact",
                    { number: call.number },
                    { silent: true }
                );
            } catch (error) {
                console.warn("Error looking for the contact who is calling", error);
            }
            if (!contact) {
                return;
            }
            call.name = contact.name;
            call.contactId = contact.id;
            if (state.incomingRinging && state.incomingCall === call) {
                setIncomingRinging(true); // for the other tabs, which only know the first name
            }
        };

        // The ringing call was declined or gave up. A call in progress is unaffected.
        const clearIncoming = () => {
            pendingIncomingSession = null;
            setIncomingRinging(false);
            if (!currentSession) {
                state.callStatus = "idle";
                state.callDirection = "idle";
                state.activeCall = null;
            }
            leaveIfTaken();
        };

        // Puts the call in progress on hold and sets it aside so another one can be
        // answered. Returns false, after telling the user why, if that is not possible.
        const parkCurrentCall = async () => {
            if (heldCall || state.callStatus !== "in_call") {
                notification.add(
                    _t("Finish or hang up the current call before answering another one."),
                    { type: "warning" }
                );
                return false;
            }
            const session = currentSession;
            try {
                await setMainCallHold(true);
            } catch (_error) {
                return false; // already notified by the helper
            }
            if (session !== currentSession) {
                return true; // it ended by itself, there is nothing left to set aside
            }
            heldCall = {
                session,
                activeCall: state.activeCall,
                direction: state.callDirection,
                startedAt: callTimerStart,
                muted: state.muted,
            };
            state.heldCall = state.activeCall;
            currentSession = null;
            currentSessionOnHold = false;
            state.holdActive = false;
            setMuteState(false);
            stopCallTimer();
            return true;
        };

        // Brings back the call set aside by parkCurrentCall. It stays on hold until the
        // user presses Resume: nobody should find their microphone live just because
        // the other caller hung up.
        const restoreHeldCall = () => {
            const { session, activeCall, direction, startedAt, muted } = heldCall;
            heldCall = null;
            state.heldCall = null;
            currentSession = session;
            currentSessionOnHold = true;
            state.holdActive = true;
            state.callStatus = "in_call";
            state.callDirection = direction;
            state.activeCall = activeCall;
            setMuteState(muted);
            startCallTimer(startedAt);
            notification.add(_t("%s is still on hold. Press Resume to talk.", activeCall.name), {
                type: "info",
            });
        };

        const onCallTerminated = (session) => {
            if (heldCall && session === heldCall.session) {
                const { name } = heldCall.activeCall;
                heldCall = null;
                state.heldCall = null;
                notification.add(_t("%s hung up while on hold.", name), { type: "info" });
                return;
            }
            if (session !== currentSession) {
                return;
            }
            unregisterSessionStream(currentSession);
            currentSession = null;
            state.callStatus = "idle";
            state.callDirection = "idle";
            state.outgoingRinging = false;
            earlyMediaActive = false;
            currentSessionOnHold = false;
            state.holdActive = false;
            setMuteState(false);
            localStreams.clear();
            stopCallTimer();
            state.activeCall = null;
            clearAttendedState({ hangupSession: true, resumeMain: false });
            if (heldCall) {
                restoreHeldCall();
            } else if (pendingIncomingSession) {
                showIncomingAsCurrent("incoming");
            }
            leaveIfTaken();
        };

        const getUnansweredCalls = () =>
            [pendingIncomingSession, attendedSession, currentSession].filter(
                (session) => session && session.state !== window.SIP.SessionState.Established
            );

        // Calls that nobody has answered yet are lost with the connection, and the PBX has
        // no way to say so. Answered ones can go on: their audio takes another path.
        const dropUnansweredCalls = () => {
            const lost = getUnansweredCalls();
            if (!lost.length) {
                return;
            }
            if (lost.includes(pendingIncomingSession)) {
                clearIncoming();
            }
            if (lost.includes(attendedSession)) {
                clearAttendedState({ resumeMain: false });
            }
            if (lost.includes(currentSession)) {
                onCallTerminated(currentSession);
            }
            for (const session of lost) {
                endCall(session, session instanceof window.SIP.Inviter ? "failed" : "missed");
                session.dispose().catch(() => {});
            }
            notification.add(_t("The call was lost because the connection to the PBX dropped."), {
                type: "danger",
            });
        };

        const configureSession = (session) => {
            currentSession = session;
            currentSessionOnHold = false;
            const { SessionState } = window.SIP;
            // No onBye here: with one, sip.js leaves it to us to answer the BYE. Without
            // it, it confirms the hangup to the PBX and moves on to Terminated.
            session.delegate = Object.assign({}, session.delegate, {
                onSessionDescriptionHandler: (sdh) => attachRemoteStream(sdh, { target: "primary" }),
            });
            if (session.sessionDescriptionHandler) {
                attachRemoteStream(session.sessionDescriptionHandler, { target: "primary" });
            }
            session.stateChange.addListener((newState) => {
                if (newState === SessionState.Established) {
                    state.callStatus = "in_call";
                    state.outgoingRinging = false;
                    if (!callTimerId) {
                        startCallTimer();
                    }
                }
                if (newState === SessionState.Terminated) {
                    onCallTerminated(session);
                }
            });
        };

        const configureAttendedSession = (session) => {
            const { SessionState } = window.SIP;
            session.delegate = Object.assign({}, session.delegate, {
                onSessionDescriptionHandler: (sdh) => attachRemoteStream(sdh, { target: "secondary" }),
            });
            if (session.sessionDescriptionHandler) {
                attachRemoteStream(session.sessionDescriptionHandler, { target: "secondary" });
            }
            session.stateChange.addListener((newState) => {
                if (newState === SessionState.Established) {
                    state.attendedReady = true;
                    state.attendedStatus = "ready";
                    state.callStatus = "attended_ready";
                }
                // A cancelled consultation ends later, when the PBX confirms it. By then
                // it must not take off hold whichever call is current.
                if (newState === SessionState.Terminated && session === attendedSession) {
                    clearAttendedState();
                }
            });
        };

        const cancelRetry = () => {
            window.clearTimeout(retryTimer);
            retryTimer = null;
        };

        const retryLater = () => {
            if (retryTimer || !userAgent) {
                return;
            }
            let delay = RETRY_REFUSED_DELAY;
            if (!refused) {
                state.status = "connecting";
                delay = Math.min(RETRY_MIN_DELAY * 2 ** failedAttempts++, RETRY_MAX_DELAY);
            }
            // Partly random, so that a PBX that comes back is not hit by every phone at once.
            retryTimer = window.setTimeout(() => {
                retryTimer = null;
                refused = false;
                recover();
            }, delay * (0.5 + Math.random() / 2));
        };

        const recover = () => (userAgent?.isConnected() ? register() : connect());

        // Connects to the PBX if it is not connected. Returns whether it ends up connected;
        // if it does not, it goes on trying by itself.
        const connect = async () => {
            const agent = userAgent;
            if (!agent || agent.isConnected()) {
                return Boolean(agent);
            }
            cancelRetry();
            const isFirstTime = agent.state === window.SIP.UserAgentState.Stopped;
            try {
                await (isFirstTime ? agent.start() : agent.reconnect());
                return true;
            } catch (error) {
                if (agent === userAgent) {
                    state.connectionError = _t("No connection to the PBX: %s", error.message);
                    retryLater();
                }
                return false;
            }
        };

        // When the computer changes networks, the PBX does not see the old connection die. For
        // a couple of minutes it goes on counting what was registered over it and, if it only
        // admits one registration, it refuses the new one. So the same request also cancels
        // the previous one made from this browser.
        const replacePreviousRegistration = (created) => {
            const previous = browser.localStorage.getItem(PHONE_NAME);
            if (!previous || previous === knownAddress) {
                return;
            }
            knownAddress = previous; // just once over each connection, in case it is refused
            const own = created.generateContactHeader(created.expires);
            created.generateContactHeader = () => {
                delete created.generateContactHeader; // back to normal for the renewals
                return `${own}, <${previous}>;expires=0`;
            };
        };

        // Asks the PBX to send this extension's calls here.
        const register = () => {
            if (registerer || !phone.held) {
                return;
            }
            if (refused) {
                retryLater();
                return;
            }
            const { Registerer, RegistererState } = window.SIP;
            const { transport } = userAgent;
            const connection = transport.ws;
            const onReject = ({ message: { statusCode, reasonPhrase } }) => {
                if (transport.ws !== connection) {
                    return; // it gave up waiting for an answer over a connection already replaced
                }
                state.connectionError = _t(
                    "The PBX did not register this extension: %s",
                    `${statusCode} ${reasonPhrase}`
                );
                if ([401, 403, 407].includes(statusCode)) {
                    refused = true;
                    cancelRetry();
                    retryLater();
                    state.status = "registration_failed";
                } else if (statusCode === 408) {
                    // No answer at all: this connection is dead, start over with another.
                    transport.disconnect().catch(() => {});
                }
            };
            // Renewed often, because that is also what reveals a connection that died without
            // the browser noticing.
            const created = new Registerer(userAgent, { expires: 120, refreshFrequency: 75 });
            // sip.js also calls it, without arguments, to renew the registration.
            const sendRegister = created.register.bind(created);
            created.register = () => sendRegister({ requestDelegate: { onReject } });
            created.stateChange.addListener((newState) => {
                if (created !== registerer) {
                    return;
                }
                if (newState === RegistererState.Registered) {
                    failedAttempts = 0;
                    state.connectionError = null;
                    state.status = "registered";
                } else {
                    dropRegisterer();
                    retryLater();
                }
            });
            registerer = created;
            replacePreviousRegistration(created);
            created.register();
        };

        // sip.js needs a new one after each disconnection.
        const dropRegisterer = () => {
            const dropped = registerer;
            registerer = null;
            dropped?.dispose(); // unregisters if it still can
        };

        const startUserAgent = () => {
            const SIP = window.SIP;
            const account = state.account;
            const uri = SIP.UserAgent.makeURI(`sip:${account.auth_username}@${account.domain}`);
            if (!uri) {
                throw new Error("Invalid SIP URI, check your SIP domain/username.");
            }
            const openMicrophone = SIP.Web.defaultMediaStreamFactory();
            const agent = new SIP.UserAgent({
                uri,
                authorizationUsername: account.auth_username,
                authorizationPassword: account.auth_password,
                displayName: account.user_display_name || account.extension || account.label,
                transportOptions: {
                    server: account.ws_uri,
                    keepAliveInterval: 30, // proxies and routers cut connections that go quiet
                },
                sessionDescriptionHandlerFactory: SIP.Web.defaultSessionDescriptionHandlerFactory(
                    async (constraints, handler) => {
                        const stream = await openMicrophone(constraints);
                        if (!handler.peerConnection) {
                            // The call ended in the meantime, and nobody else would turn it off.
                            stream.getTracks().forEach((track) => track.stop());
                        }
                        return stream;
                    }
                ),
                sessionDescriptionHandlerFactoryOptions: {
                    peerConnectionConfiguration: {
                        iceServers: buildIceServers(account),
                    },
                },
                sessionDescriptionHandlerOptions: {
                    constraints: { audio: true, video: false },
                },
            });
            // Asterisk does not write down the address that the phone gives when registering, but
            // the one its connection comes from, and it only shows it when it calls the phone.
            // Cancelling a registration takes that exact address.
            const { contact, transport } = agent;
            const { user: name, host } = contact.uri;
            const requestToOtherAddress = new RegExp(`^[A-Z]+ (sip:${name}@(?!${host})[^\\s>]+)`);
            const receive = transport.onMessage;
            transport.onMessage = (message) => {
                const address = requestToOtherAddress.exec(message)?.[1];
                const isRegisteredHere = agent === userAgent && registerer;
                if (address && address !== knownAddress && isRegisteredHere) {
                    knownAddress = address;
                    browser.localStorage.setItem(PHONE_NAME, address);
                }
                receive(message);
            };
            agent.delegate = {
                onConnect: () => {
                    if (agent !== userAgent) {
                        return;
                    }
                    knownAddress = null;
                    if (!refused) {
                        state.connectionError = null;
                        state.status = "connected";
                    }
                    register();
                    [heldCall?.session, attendedSession, currentSession].forEach(refreshCall);
                },
                onDisconnect: () => {
                    if (agent !== userAgent) {
                        return;
                    }
                    dropRegisterer();
                    dropUnansweredCalls();
                    retryLater();
                },
                onInvite: (invitation) => handleIncomingInvitation(invitation),
            };
            userAgent = agent;
            refused = false;
            failedAttempts = 0;
            state.status = "connecting";
            connect();
        };

        // The callee is alerting. A 183 (or a 180) carrying SDP means the network
        // is sending us real ringback or an announcement, which reaches the user
        // through the normal remote stream; anything else is silent on the wire,
        // so the panel has to generate a ringback tone locally.
        const handleOutgoingProgress = (response) => {
            const message = response?.message;
            const statusCode = message?.statusCode;
            if (statusCode !== 180 && statusCode !== 183) {
                return;
            }
            if (message?.body && String(message.body).trim()) {
                earlyMediaActive = true;
                state.outgoingRinging = false;
            } else if (!earlyMediaActive) {
                state.outgoingRinging = true;
            }
        };

        const handleIncomingInvitation = (invitation) => {
            const { name, number } = getIdentityDetails(invitation.remoteIdentity);
            trackCall(invitation, "incoming", number, name === number ? "" : name);
            if (pendingIncomingSession) {
                invitation.reject();
                return;
            }
            pendingIncomingSession = invitation;
            invitation.delegate = {
                onCancel: ({ request }) => {
                    // In a group of extensions it stops ringing here when a colleague answers.
                    const reasons = request.getHeaders("reason").join();
                    if (/SIP\s*;\s*cause=200|Q\.850\s*;\s*cause=26/i.test(reasons)) {
                        endCall(invitation, "elsewhere");
                    }
                },
            };
            state.incomingCall = { direction: "incoming", name, number, contactId: null };
            setIncomingRinging(true);
            if (!currentSession) {
                showIncomingAsCurrent("incoming");
            }
            findContact(state.incomingCall);
            invitation.stateChange.addListener((newState) => {
                if (newState === window.SIP.SessionState.Terminated && pendingIncomingSession === invitation) {
                    clearIncoming();
                }
            });
        };

        // To the PBX every connected tab is one more phone: they would all ring at once, and
        // some PBXs accept only one. So the phone is in a single tab: the first one opened
        // or, from then on, the last one where it was used.
        const phone = createTabLock(PHONE_NAME, {
            // If it was lost during a call that is still going on, it is already set up.
            onTaken: () => (userAgent ? recover() : initialize()),
            onLost: () => leaveIfTaken(),
        });

        // Disconnects this tab if another one has the phone now.
        const leaveIfTaken = () => {
            if (phone.held) {
                return;
            }
            if (currentSession || pendingIncomingSession) {
                dropRegisterer(); // no more calls here, but this one goes on
                return;
            }
            stopUserAgent();
            initPromise = null;
            state.status = "in another tab";
        };

        const initialize = () => {
            initPromise ??= (async () => {
                state.loading = true;
                state.error = null;
                try {
                    const result = await rpcRequest("/phone/webphone/config", {}, { silent: true });
                    state.hasAccount = result.has_account;
                    state.account = result.account || null;
                    if (!state.hasAccount) {
                        state.status = "no_account";
                        return;
                    }
                    await ensureSipLibrary();
                    if (phone.held && !userAgent) {
                        startUserAgent();
                    }
                } catch (error) {
                    console.error("Webphone initialization error", error);
                    state.error = error.message || String(error);
                    initPromise = null; // try again the next time the phone is used
                } finally {
                    state.loading = false;
                }
            })();
            return initPromise;
        };

        // For when the user is about to use the phone in this tab.
        const ensureInitialized = async () => {
            if (state.needsHttps) {
                // It would ring without being able to answer, and take the place of a phone
                // that can. The password would also reach the browser unencrypted.
                return;
            }
            if (!initPromise) {
                state.loading = true;
            }
            await phone.take();
            await initialize();
        };

        const togglePanel = async () => {
            if (!state.panelOpen) {
                await ensureInitialized();
            }
            state.panelOpen = !state.panelOpen;
            if (!state.panelOpen) {
                state.minimized = false;
                state.historyPanelOpen = false;
            }
        };

        // Says what could not be done and why, which is nearly always the microphone.
        const notifyFailedCall = (message, error) => {
            const reasons = {
                NotAllowedError: _t(
                    "The browser is not allowed to use the microphone. Allow it for this page and try again."
                ),
                NotFoundError: _t("No microphone was found. Connect one and try again."),
                NotReadableError: _t(
                    "The microphone does not respond. Another program may be using it."
                ),
            };
            notification.add(`${message} ${reasons[error.name] || error.message}`, {
                type: "danger",
            });
        };

        const ensureReadyForCall = async () => {
            if (state.needsHttps) {
                notification.add(
                    _t("The phone needs HTTPS: without it the browser gives no access to the microphone."),
                    { type: "warning" }
                );
                return false;
            }
            await ensureInitialized();
            if (!state.hasAccount) {
                notification.add(_t("You do not have an active SIP account."), { type: "warning" });
                return false;
            }
            if (!(await connect())) {
                notification.add(_t("Webphone is not ready yet. Please retry in a few seconds."), {
                    type: "warning",
                });
                return false;
            }
            return true;
        };

        const placeCall = async () => {
            const ready = await ensureReadyForCall();
            // Checked after waiting: with two quick clicks both get this far, and the
            // second would leave the first call running with no way to hang it up.
            if (!ready || currentSession) {
                return;
            }
            const label = (state.dialNumber || "").trim();
            if (!label) {
                notification.add(_t("Enter a destination number first."), { type: "warning" });
                return;
            }
            const target = sanitizeSipTarget(label);
            const SIP = window.SIP;
            const destination = target
                && SIP.UserAgent.makeURI(`sip:${target}@${state.account.domain}`);
            if (!destination) {
                notification.add(_t("The destination SIP URI is invalid."), { type: "danger" });
                return;
            }
            state.callDirection = "outgoing";
            state.activeCall = {
                direction: "outgoing",
                name: label,
                number: label,
            };
            state.callStatus = "dialing";
            earlyMediaActive = false;
            state.outgoingRinging = false;
            let inviter = null;
            try {
                inviter = new SIP.Inviter(userAgent, destination, {
                    earlyMedia: true,
                    sessionDescriptionHandlerOptions: {
                        constraints: { audio: true, video: false },
                    },
                });
                configureSession(inviter);
                await inviteAndTrack(inviter, target, handleOutgoingProgress);
            } catch (error) {
                console.error("Error placing webphone call", error);
                notifyFailedCall(_t("Unable to place the call."), error);
                onCallTerminated(inviter);
            }
        };

        const callNumber = async (number) => {
            state.panelOpen = true;
            await ensureInitialized();
            if (!number) {
                return;
            }
            state.dialNumber = number;
            await placeCall();
        };

        const acceptIncoming = async () => {
            const session = pendingIncomingSession;
            if (!session || answering) {
                return;
            }
            if (currentSession) {
                answering = true;
                const parked = await parkCurrentCall().finally(() => {
                    answering = false;
                });
                if (!parked) {
                    return;
                }
                if (pendingIncomingSession !== session) {
                    // The second caller gave up while the first was being put on hold.
                    if (heldCall) {
                        restoreHeldCall();
                    }
                    return;
                }
            }
            pendingIncomingSession = null;
            setIncomingRinging(false);
            state.panelOpen = true; // it has the buttons to hang up, hold and mute
            showIncomingAsCurrent("connecting");
            configureSession(session);
            try {
                await session.accept({
                    sessionDescriptionHandlerOptions: {
                        constraints: { audio: true, video: false },
                    },
                });
            } catch (error) {
                console.error("Error accepting call", error);
                notifyFailedCall(_t("Unable to accept the call."), error);
                onCallTerminated(session);
            }
        };

        const rejectIncoming = () => {
            if (!pendingIncomingSession) {
                return;
            }
            endCall(pendingIncomingSession, "declined");
            pendingIncomingSession.reject();
            clearIncoming();
        };

        const hangup = () => {
            if (attendedSession) {
                clearAttendedState({ hangupSession: true, resumeMain: false });
            }
            if (!currentSession) {
                rejectIncoming();
                return;
            }
            const { SessionState } = window.SIP;
            try {
                if (
                    currentSession.state === SessionState.Establishing &&
                    typeof currentSession.cancel === "function"
                ) {
                    currentSession.cancel();
                } else if (typeof currentSession.bye === "function") {
                    currentSession.bye();
                } else if (typeof currentSession.dispose === "function") {
                    currentSession.dispose();
                }
            } catch (error) {
                console.warn("Error hanging up call", error);
            }
        };

        const transferCall = async () => {
            if (!currentSession || !["in_call", "conference"].includes(state.callStatus)) {
                notification.add(_t("You need to be in a call to transfer it."), { type: "warning" });
                return;
            }
            if (state.attendedActive && !state.conferenceActive) {
                notification.add(_t("Finish or cancel the attended transfer first."), {
                    type: "warning",
                });
                return;
            }
            if (state.conferenceActive) {
                notification.add(_t("Transfer is disabled during a conference."), { type: "warning" });
                return;
            }
            const target = sanitizeSipTarget(state.dialNumber);
            if (!target) {
                notification.add(_t("Enter a destination number to transfer the call."), {
                    type: "warning",
                });
                return;
            }
            const SIP = window.SIP;
            const destination = SIP.UserAgent.makeURI(`sip:${target}@${state.account.domain}`);
            if (!destination) {
                notification.add(_t("The transfer destination is invalid."), { type: "danger" });
                return;
            }
            state.callStatus = "transferring";
            try {
                await currentSession.refer(destination);
                notification.add(_t("Transfer initiated."), { type: "success" });
            } catch (error) {
                console.error("Error transferring call", error);
                notification.add(_t("Unable to transfer the call."), { type: "danger" });
                state.callStatus = "in_call";
            }
        };

        const toggleHold = async () => {
            if (!currentSession) {
                notification.add(_t("No active call to put on hold."), { type: "warning" });
                return;
            }
            if (state.attendedActive) {
                notification.add(_t("Cannot toggle hold while an attended transfer or conference is running."), {
                    type: "warning",
                });
                return;
            }
            const targetState = !state.holdActive;
            try {
                await setMainCallHold(targetState);
            } catch (_error) {
                // errors already notified inside helper when not silent
            }
        };

        const toggleMute = () => {
            if (!currentSession && !attendedSession) {
                notification.add(_t("No active audio session to mute."), { type: "warning" });
                return;
            }
            setMuteState(!state.muted);
        };

        const toggleHistoryPanel = () => {
            state.historyPanelOpen = !state.historyPanelOpen;
            if (state.historyPanelOpen) {
                updateHistory();
            }
        };

        const startConference = async () => {
            if (!currentSession || !attendedSession) {
                notification.add(_t("You need two active calls to start a conference."), {
                    type: "warning",
                });
                return;
            }
            if (!state.attendedReady) {
                notification.add(_t("Wait until the consult call is connected before conferencing."), {
                    type: "warning",
                });
                return;
            }
            if (state.conferenceActive) {
                return;
            }
            try {
                await setMainCallHold(false, { silent: true });
            } catch (_error) {
                notification.add(_t("Unable to resume the original caller for conferencing."), {
                    type: "danger",
                });
                return;
            }
            state.conferenceActive = true;
            state.callStatus = "conference";
            state.attendedStatus = "conference";
            state.holdActive = false;
            if (currentSession.sessionDescriptionHandler) {
                attachRemoteStream(currentSession.sessionDescriptionHandler, { target: "primary" });
            }
            if (attendedSession.sessionDescriptionHandler) {
                attachRemoteStream(attendedSession.sessionDescriptionHandler, { target: "secondary" });
            }
        };

        const endConference = () => {
            if (!state.conferenceActive) {
                return;
            }
            clearAttendedState({ hangupSession: true });
            state.conferenceActive = false;
            notification.add(_t("Conference ended."), { type: "info" });
        };

        const startAttendedTransfer = async () => {
            if (!currentSession || state.callStatus !== "in_call") {
                notification.add(_t("You need to be in a call to start an attended transfer."), {
                    type: "warning",
                });
                return;
            }
            if (attendedSession) {
                notification.add(_t("An attended transfer is already in progress."), {
                    type: "warning",
                });
                return;
            }
            if (!userAgent) {
                notification.add(_t("Webphone is not ready for an attended transfer yet."), {
                    type: "warning",
                });
                return;
            }
            const label = (state.dialNumber || "").trim();
            const target = sanitizeSipTarget(label);
            if (!target) {
                notification.add(_t("Enter a destination number to consult before transferring."), {
                    type: "warning",
                });
                return;
            }
            const SIP = window.SIP;
            const destination = SIP.UserAgent.makeURI(`sip:${target}@${state.account.domain}`);
            if (!destination) {
                notification.add(_t("The consult destination is invalid."), { type: "danger" });
                return;
            }
            try {
                await setMainCallHold(true, { silent: true });
            } catch (error) {
                return;
            }
            state.attendedActive = true;
            state.attendedReady = false;
            state.attendedNumber = label;
            state.attendedStatus = "consulting";
            state.callStatus = "attended_consult";
            state.conferenceActive = false;
            try {
                const inviter = new SIP.Inviter(userAgent, destination, {
                    earlyMedia: true,
                    sessionDescriptionHandlerOptions: {
                        constraints: { audio: true, video: false },
                    },
                });
                attendedSession = inviter;
                configureAttendedSession(inviter);
                await inviteAndTrack(inviter, target);
            } catch (error) {
                console.error("Error starting attended transfer", error);
                notifyFailedCall(_t("Unable to start the attended transfer."), error);
                clearAttendedState({ hangupSession: true });
                state.callStatus = currentSession ? "in_call" : "idle";
            }
        };

        const completeAttendedTransfer = async () => {
            if (!currentSession || !attendedSession) {
                notification.add(_t("No attended transfer is currently in progress."), {
                    type: "warning",
                });
                return;
            }
            if (state.conferenceActive) {
                notification.add(_t("Cannot transfer while a conference is active."), {
                    type: "warning",
                });
                return;
            }
            if (!state.attendedReady) {
                notification.add(_t("Wait until the consult call is connected before transferring."), {
                    type: "warning",
                });
                return;
            }
            state.attendedStatus = "transferring";
            state.callStatus = "attended_transferring";
            try {
                await currentSession.refer(attendedSession);
                notification.add(_t("Attended transfer initiated."), { type: "success" });
                clearAttendedState({ hangupSession: true, resumeMain: false });
                hangup();
            } catch (error) {
                console.error("Error completing attended transfer", error);
                notification.add(_t("Unable to complete the attended transfer."), {
                    type: "danger",
                });
                state.attendedStatus = "ready";
                state.callStatus = "attended_ready";
            }
        };

        const cancelAttendedTransfer = () => {
            if (!attendedSession && !state.attendedActive) {
                return;
            }
            const wasConference = state.conferenceActive;
            clearAttendedState({ hangupSession: true });
            notification.add(
                wasConference ? _t("Conference ended.") : _t("Attended transfer cancelled."),
                { type: "info" }
            );
        };

        const updateDialNumber = (value) => {
            state.dialNumber = value;
        };

        const resolveDtmfSession = () => {
            if (state.attendedActive && attendedSession && ["attended_consult", "attended_ready"].includes(state.callStatus)) {
                return attendedSession;
            }
            return currentSession;
        };

        const sendDtmf = async (digit) => {
            if (!digit || !/^[0-9*#A-D]$/.test(digit)) {
                return false;
            }
            const session = resolveDtmfSession();
            if (!session) {
                return false;
            }
            const SessionState = window.SIP?.SessionState;
            if (SessionState && session.state !== SessionState.Established) {
                return false;
            }
            const sdh = session.sessionDescriptionHandler;
            if (sdh?.sendDtmf) {
                try {
                    const sent = sdh.sendDtmf(digit);
                    if (sent) {
                        return true;
                    }
                } catch (error) {
                    console.warn("Webphone failed to send RTP DTMF", error);
                }
            }
            if (typeof session.info === "function") {
                try {
                    await session.info({
                        requestOptions: {
                            body: {
                                contentDisposition: "render",
                                contentType: "application/dtmf-relay",
                                content: `Signal=${digit}\r\nDuration=250`,
                            },
                        },
                    });
                    return true;
                } catch (error) {
                    console.warn("Webphone failed to send INFO DTMF", error);
                }
            }
            return false;
        };

        const appendDigit = (digit) => {
            state.dialNumber = (state.dialNumber || "") + digit;
        };

        const backspaceDigit = () => {
            state.dialNumber = (state.dialNumber || "").slice(0, -1);
        };

        const setAudioElements = (primaryEl, secondaryEl) => {
            primaryAudioElement = primaryEl;
            secondaryAudioElement = secondaryEl;
            reattachCurrentSessionAudio();
            if (attendedSession?.sessionDescriptionHandler) {
                attachRemoteStream(attendedSession.sessionDescriptionHandler, { target: "secondary" });
            }
        };

        const closePanel = () => {
            state.panelOpen = false;
            state.minimized = false;
        };

        const toggleMinimized = () => {
            if (!state.panelOpen) {
                return;
            }
            state.minimized = !state.minimized;
        };

        // Not `beforeunload`: it also fires for mailto: links and for downloads, after which
        // the page is still there.
        window.addEventListener("pagehide", () => stopUserAgent());
        window.addEventListener("online", () => {
            // After being offline the connection may be dead even if it still looks open.
            if (userAgent?.isConnected() && !getUnansweredCalls().length) {
                userAgent.transport.disconnect().catch(() => {});
            }
            connect();
            sendUnsentCalls();
        });
        sendUnsentCalls();
        phone.wait();

        return {
            state,
            togglePanel,
            closePanel,
            toggleMinimized,
            ensureInitialized,
            placeCall,
            callNumber,
            acceptIncoming,
            rejectIncoming,
            hangup,
            transferCall,
            toggleHold,
            toggleMute,
            toggleHistoryPanel,
            startConference,
            endConference,
            startAttendedTransfer,
            completeAttendedTransfer,
            cancelAttendedTransfer,
            updateDialNumber,
            sendDtmf,
            appendDigit,
            backspaceDigit,
            setAudioElements,
        };
    },
});

// Lets only one of the browser's tabs have something. The first one that waits for it gets
// it and, when that tab is closed, the next one does. Any of them can also take it at once.
function createTabLock(name, { onTaken, onLost }) {
    const { locks } = navigator; // only available over HTTPS, like the microphone
    let current = null;
    let waiting = false;
    let taking = null;

    const request = (options) =>
        new Promise((resolve) => {
            const claim = {};
            const onGranted = () => {
                current = claim;
                resolve();
                onTaken();
                return new Promise(() => {}); // until the tab is closed or another takes it
            };
            if (!locks) {
                onGranted();
                return;
            }
            locks.request(name, options, onGranted).catch(() => {
                if (current === claim) {
                    current = null;
                    lock.wait();
                    onLost();
                }
            });
        });

    const lock = {
        get held() {
            return Boolean(current);
        },
        async wait() {
            if (locks && !waiting) {
                waiting = true;
                await request({});
                waiting = false;
            }
        },
        async take() {
            if (!current) {
                taking ??= request({ steal: true });
                await taking;
                taking = null;
            }
        },
    };
    return lock;
}

// Characters humans use to make a number readable. They are either rejected by
// SIP.UserAgent.makeURI (spaces) or, worse, accepted verbatim and sent to the
// PBX as part of the dialled user (parentheses, dashes), which no dial plan
// routes. Stripped before building the SIP URI; the displayed value is left
// untouched.
const DIAL_SEPARATORS = /[\s ()./\\–—-]/g;

function sanitizeSipTarget(value) {
    const trimmed = (value || "").trim();
    if (!trimmed) {
        return "";
    }
    // A "+" is only meaningful in E.164 position, so keep it only when leading.
    const international = trimmed.startsWith("+");
    const stripped = trimmed.replace(DIAL_SEPARATORS, "").replace(/\+/g, "");
    return international ? `+${stripped}` : stripped;
}

function buildIceServers(account) {
    const servers = [];
    if (account.stun_server) {
        servers.push({ urls: account.stun_server });
    }
    if (account.turn_server) {
        const entry = { urls: account.turn_server };
        if (account.turn_username) {
            entry.username = account.turn_username;
        }
        if (account.turn_password) {
            entry.credential = account.turn_password;
        }
        servers.push(entry);
    }
    if (!servers.length) {
        servers.push({ urls: "stun:stun.l.google.com:19302" });
    }
    return servers;
}

// How a call went, by what was noted down while it lasted.
function getOutcome({ direction, answeredAt, cancelled, rang, statusCode }) {
    if (answeredAt) {
        return "answered";
    }
    if (direction === "incoming") {
        return "missed";
    }
    if ([486, 600].includes(statusCode)) {
        return "busy";
    }
    // The code alone is not enough: some PBXs report as congestion that nobody answered.
    return cancelled || rang || statusCode === 480 ? "no_answer" : "failed";
}

function getIdentityDetails(identity) {
    if (!identity) {
        return { name: _t("Unknown"), number: _t("Unknown") };
    }
    const number =
        (identity.uri && identity.uri.user) ||
        identity.number ||
        identity.contact ||
        identity.id ||
        null;
    const name = identity.displayName || identity.friendlyName || number || _t("Unknown");
    return {
        name,
        number: number || name,
    };
}
