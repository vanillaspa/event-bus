/**
 * @fileoverview Compact, memory-safe, element-scoped custom event bus.
 *
 * Scopes listeners by host `HTMLElement` and cleans them up on
 * `component:disconnected`, with `WeakMap` and `WeakRef` for GC safety.
 * Uses `contextRefs` so index lookups and removals per `(context, type)`
 * run in O(1) without scanning `typeIndex` sets.
 *
 * Behavior:
 * - Registering the same listener twice for the same `(context, type)` is a no-op.
 * - Handler arrays are replaced, never mutated in place; a listener removed
 *   during a dispatch is not called afterwards.
 * - A throwing handler is reported via `console.error` and does not stop the others.
 * - Targeted dispatch (explicit or implicit context) is O(1); only a true
 *   broadcast iterates the subscribers of the type.
 * - The disconnect hook is re-armed after cleanup, so reconnected elements
 *   are cleaned up again on their next detach.
 *
 * Exposed on `window.eventbus` (frozen) by `setup.js` after import.
 *
 * @module event-bus
 */

/** @type {'eventbus'} */
export const name = 'eventbus';

/** @type {WeakMap<HTMLElement, Map<string, Function[]>>} */
const contextListeners = new WeakMap();

/** @type {WeakMap<HTMLElement, Map<string, WeakRef<HTMLElement>>>} */
const contextRefs = new WeakMap();

/** @type {WeakMap<HTMLElement, () => void>} */
const cleanupHooks = new WeakMap();

/** @type {Map<string, Set<WeakRef<HTMLElement>>>} */
const typeIndex = new Map();

const DISCONNECT_EVENT = 'component:disconnected';

function detachTypeRef(type, ref) {
    const refs = typeIndex.get(type);
    if (!refs) return;
    refs.delete(ref);
    if (refs.size === 0) typeIndex.delete(type);
}

/**
 * Calls the handlers of `ctx` for `event.type`. Errors are logged, not thrown.
 *
 * @param {HTMLElement} ctx
 * @param {Event} event
 */
function callHandlers(ctx, event) {
    const snapshot = contextListeners.get(ctx)?.get(event.type);
    if (!snapshot) return;

    for (const handler of snapshot) {
        // Skip handlers removed by an earlier handler during this dispatch.
        const current = contextListeners.get(ctx)?.get(event.type);
        if (current !== snapshot && !current?.includes(handler)) continue;

        try {
            handler.call(ctx, event);
        } catch (error) {
            console.error(`[${name}] handler for "${event.type}" threw:`, error);
        }
    }
}

/**
 * Register a listener for `type` events scoped to `context`.
 * Registering the same listener again for the same `(context, type)` is ignored.
 *
 * @param {string} type - Event type string (e.g. `'sqlite:statement'`).
 * @param {function(Event): void} listener - Handler to invoke on dispatch.
 * @param {HTMLElement} context - Scoping host `HTMLElement`.
 */
export function addEventListener(type, listener, context) {
    if (typeof type !== 'string' || type.length === 0) return;
    if (!(context instanceof HTMLElement) || typeof listener !== 'function') return;

    if (!contextListeners.has(context)) {
        contextListeners.set(context, new Map());
        contextRefs.set(context, new Map());
        if (!cleanupHooks.has(context)) {
            const hook = () => removeAllEventListeners(context);
            cleanupHooks.set(context, hook);
            context.addEventListener(DISCONNECT_EVENT, hook, { once: true });
        }
    }

    const byType = contextListeners.get(context);
    const handlers = byType.get(type) ?? [];
    if (!handlers.includes(listener)) byType.set(type, [...handlers, listener]);

    const byTypeRef = contextRefs.get(context);
    if (!byTypeRef.has(type)) {
        const ref = new WeakRef(context);
        byTypeRef.set(type, ref);

        let refs = typeIndex.get(type);
        if (!refs) {
            refs = new Set();
            typeIndex.set(type, refs);
        }
        refs.add(ref);
    }
}

/**
 * Remove a previously registered listener.
 *
 * @param {string} type - Event type string.
 * @param {function(Event): void} listener - The exact listener reference to remove.
 * @param {HTMLElement} context - The context the listener was registered under.
 */
export function removeEventListener(type, listener, context) {
    if (typeof type !== 'string' || type.length === 0) return;
    if (!(context instanceof HTMLElement)) return;

    const byType = contextListeners.get(context);
    const handlers = byType?.get(type);
    if (!handlers) return;

    const remaining = handlers.filter((h) => h !== listener);
    if (remaining.length === handlers.length) return;

    if (remaining.length > 0) {
        byType.set(type, remaining);
        return;
    }

    byType.delete(type);
    const byTypeRef = contextRefs.get(context);
    const ref = byTypeRef?.get(type);
    if (ref) {
        byTypeRef.delete(type);
        detachTypeRef(type, ref);
    }
}

/**
 * Remove all listeners registered under `context`, across all event types.
 *
 * @param {HTMLElement} context - The context whose listeners should all be removed.
 */
export function removeAllEventListeners(context) {
    if (!(context instanceof HTMLElement)) return;

    const byType = contextListeners.get(context);
    const byTypeRef = contextRefs.get(context);

    if (byType && byTypeRef) {
        for (const type of byType.keys()) {
            const ref = byTypeRef.get(type);
            if (ref) {
                byTypeRef.delete(type);
                detachTypeRef(type, ref);
            }
        }
    }

    contextListeners.delete(context);
    contextRefs.delete(context);

    // Remove the disconnect hook so the next registration arms a fresh one.
    const hook = cleanupHooks.get(context);
    if (hook) {
        cleanupHooks.delete(context);
        context.removeEventListener(DISCONNECT_EVENT, hook);
    }
}

/**
 * Dispatch `event` to all matching listeners.
 *
 * If `context` is provided, only listeners registered under that exact context
 * receive the event. If omitted, falls back to `event.detail?.target` or
 * `event.target` as an implicit context. If that is also absent the event is
 * delivered to all registered listeners for its type (true broadcast).
 *
 * @param {Event|CustomEvent} event - The event to dispatch.
 * @param {HTMLElement} [context] - Optional explicit routing context.
 */
export function dispatchEvent(event, context = undefined) {
    if (!event || typeof event.type !== 'string') return;

    if (!context) {
        context = event instanceof CustomEvent ? event.detail?.target : event.target;
    }

    // Targeted dispatch: direct lookup instead of scanning all subscribers.
    if (context) {
        if (context instanceof HTMLElement) callHandlers(context, event);
        return;
    }

    const refs = typeIndex.get(event.type);
    if (!refs) return;

    for (const ref of [...refs]) {
        const ctx = ref.deref();
        if (!ctx) {
            detachTypeRef(event.type, ref);
            continue;
        }
        callHandlers(ctx, event);
    }
}