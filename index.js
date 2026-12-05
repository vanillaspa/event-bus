/**
 * @fileoverview Compact, memory-safe, element-scoped custom event bus.
 *
 * Scopes listeners by host `HTMLElement` and cleans them up on
 * `component:disconnected`, with `WeakMap` and `WeakRef` for GC safety.
 * Uses `contextRefs` so index lookups and removals per `(context, type)`
 * run in O(1) without scanning `typeIndex` sets.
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

/** @type {WeakSet<HTMLElement>} */
const autoCleanup = new WeakSet();

/** @type {Map<string, Set<WeakRef<HTMLElement>>>} */
const typeIndex = new Map();

function detachTypeRef(type, ref) {
    const refs = typeIndex.get(type);
    if (!refs) return;
    refs.delete(ref);
    if (refs.size === 0) typeIndex.delete(type);
}

/**
 * Register a listener for `type` events scoped to `context`.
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
        if (!autoCleanup.has(context)) {
            autoCleanup.add(context);
            context.addEventListener(
                'component:disconnected',
                () => removeAllEventListeners(context),
                { once: true }
            );
        }
    }

    const byType = contextListeners.get(context);
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(listener);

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

    const index = handlers.indexOf(listener);
    if (index > -1) handlers.splice(index, 1);

    if (handlers.length === 0) {
        byType.delete(type);
        const byTypeRef = contextRefs.get(context);
        const ref = byTypeRef?.get(type);
        if (ref) {
            byTypeRef.delete(type);
            detachTypeRef(type, ref);
        }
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

    const refs = typeIndex.get(event.type);
    if (!refs) return;

    for (const ref of [...refs]) {
        const ctx = ref.deref();
        if (!ctx) {
            detachTypeRef(event.type, ref);
            continue;
        }
        if (context && ctx !== context) continue;

        const handlers = contextListeners.get(ctx)?.get(event.type);
        if (handlers) {
            for (const handler of [...handlers]) {
                handler.call(ctx, event);
            }
        }
    }
}