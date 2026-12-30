/** @odoo-module **/

import { useEffect, useExternalListener } from "@odoo/owl";
import { browser } from "@web/core/browser/browser";
import { makeDraggableHook } from "@web/core/utils/draggable_hook_builder_owl";
import { clamp } from "@web/core/utils/numbers";

const MARGIN = 8; // always free between the element and the edges of the window

// The start is the left, or the right if the page is read from there. The end, the opposite one.
const EDGES = {
    start: "insetInlineStart",
    end: "insetInlineEnd",
    top: "top",
    bottom: "bottom",
};

const useDragInWindow = makeDraggableHook({
    name: "useDragInWindow",
    onWillStartDrag({ ctx, addCleanup, addStyle, callHandler }) {
        const { element } = ctx.current;
        // A sheet over the page, right under the element. Odoo's hook does not let the element
        // out of it, and it keeps the pointer from getting lost in an embedded page.
        const container = document.createElement("div");
        const zIndex = getComputedStyle(element).zIndex - 1;
        addStyle(container, { position: "fixed", cursor: "grabbing", zIndex });
        element.after(container);
        ctx.current.container = container;
        // By then the hook has already taken its own styles off the element.
        addCleanup(() => {
            container.remove();
            callHandler("onReleased", {});
        });
        return { element, container };
    },
    onDragStart({ ctx, addStyle }) {
        addStyle(ctx.current.element, { right: "auto", bottom: "auto" });
    },
    onDrop: ({ ctx }) => ({ element: ctx.current.element }),
});

/**
 * @param {HTMLElement} el
 * @returns {Record<keyof EDGES, number>} its distance from each edge of the window
 */
export function getDistances(el) {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const isRTL = getComputedStyle(el).direction === "rtl";
    return {
        start: isRTL ? clientWidth - right : left,
        end: isRTL ? left : clientWidth - right,
        top,
        bottom: clientHeight - bottom,
    };
}

function readSpot(storageKey) {
    try {
        const spot = JSON.parse(browser.localStorage.getItem(storageKey));
        const distances = [spot.start ?? spot.end, spot.top ?? spot.bottom];
        return distances.every(Number.isFinite) ? spot : null;
    } catch {
        return null; // never moved, or not something saved by this hook
    }
}

/**
 * Lets the user drag an element around the window, and remembers in the browser where it was
 * left. What is kept is its distance from the nearest edges: that way it stays in its corner
 * when the window, or the element itself, changes size. It never goes out of the window.
 *
 * Those edges are also in its `data-anchor` attribute, for the styles that depend on them.
 *
 * @param {Object} params
 * @param {{ el: HTMLElement | null }} params.ref the element, which may come and go
 * @param {string} params.elements selector of that same element
 * @param {string} [params.handle] what it is dragged by, instead of the whole element
 * @param {string} [params.ignore] what it is not dragged by
 * @param {string} [params.anchor] the part that stays in place when the rest comes and goes
 * @param {string} params.storageKey
 * @param {(el: HTMLElement) => Object} params.getDefaultSpot its place until the user moves it,
 *  such as `{ end: 24, bottom: 24 }`
 * @param {() => void} [params.onMoved]
 * @returns {() => void} puts the element in its place again
 */
export function useMovable({ ref, anchor, storageKey, getDefaultSpot, onMoved, ...params }) {
    const getAnchor = (el) => (anchor ? el.querySelector(anchor) : el);

    const putInPlace = () => {
        const el = ref.el;
        if (!el) {
            return;
        }
        const { clientWidth, clientHeight } = document.documentElement;
        const spot = readSpot(storageKey) || getDefaultSpot(el);
        const keepDistance = (first, last, room) => {
            const [edge, opposite] = first in spot ? [first, last] : [last, first];
            el.style[EDGES[edge]] = `${clamp(spot[edge], MARGIN, room - MARGIN)}px`;
            el.style[EDGES[opposite]] = "auto";
            return edge;
        };
        el.dataset.anchor = [
            keepDistance("start", "end", clientWidth - el.offsetWidth),
            keepDistance("top", "bottom", clientHeight - el.offsetHeight),
        ].join(" ");
    };

    const drag = useDragInWindow({
        ignore: "button",
        ...params,
        ref,
        touchDelay: 0,
        edgeScrolling: { enabled: false },
        onWillStartDrag: ({ element, container }) => {
            // The anchor can go anywhere. The rest will find its room when it is released.
            const whole = getDistances(element);
            const part = getDistances(getAnchor(element));
            for (const edge in EDGES) {
                container.style[EDGES[edge]] = `${MARGIN + whole[edge] - part[edge]}px`;
            }
        },
        onDrop: ({ element }) => {
            const { start, end, top, bottom } = getDistances(getAnchor(element));
            const spot = {
                ...(start < end ? { start } : { end }),
                ...(top < bottom ? { top } : { bottom }),
            };
            browser.localStorage.setItem(storageKey, JSON.stringify(spot));
        },
        onReleased: () => {
            putInPlace();
            onMoved?.();
        },
    });

    const update = () => {
        if (!drag.dragging) {
            putInPlace();
        }
    };
    useEffect(() => update()); // after every render, because its size may have changed
    useExternalListener(window, "resize", update);
    return update;
}
