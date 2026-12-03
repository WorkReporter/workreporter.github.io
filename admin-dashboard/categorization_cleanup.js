/*
 * categorization_cleanup.js
 *
 * Keeps a manager's categorizations (managerSelectionPreferences/{managerUid}/{employeeId})
 * in sync with the employee's reports, so a categorization never outlives - or silently
 * re-attaches to a different - task.
 *
 * Categorization keys:
 *   `${reportId}_${index}`                    -> type ('seminar' | 'active' | 'relative' | 'equal' | 'custom' ...)
 *   `${reportId}_${index}_custom`             -> free text
 *   `${reportId}_${index}_activeResearcher`   -> researcher name
 *   `${reportId}_${index}_sig`                -> signature of the task the categorization was made for
 * `index` is the task's position AFTER normalizeEntries (nulls removed) - the same index the
 * dashboard uses to build stable ids.
 *
 * Pure functions only (no Firebase, no DOM) so they can be unit-tested in Node.
 * Works in the browser (window.CategorizationCleanup) and in Node (require).
 */
(function (root) {
    'use strict';

    const SUFFIXES = ['_custom', '_activeResearcher', '_sig'];
    const SIG_SUFFIX = '_sig';

    function normalizeEntries(entries) {
        if (Array.isArray(entries)) return entries.filter(e => e != null);
        if (entries && typeof entries === 'object') return Object.values(entries).filter(e => e != null);
        return [];
    }

    function cleanText(value) {
        return String(value == null ? '' : value).trim().replace(/\s+/g, ' ');
    }

    // Hours are deliberately excluded: changing only the hours keeps the categorization.
    function taskSignature(entry) {
        if (!entry || typeof entry !== 'object') return '';
        return cleanText(entry.researcher) + '|' + cleanText(entry.detail);
    }

    // Splits a categorization key into its base id and suffix ('' for the primary key).
    function splitKey(key) {
        const k = String(key);
        for (const suf of SUFFIXES) {
            if (k.endsWith(suf) && k.length > suf.length) return { base: k.slice(0, -suf.length), suffix: suf };
        }
        return { base: k, suffix: '' };
    }

    // 'daily_2026-04-12_3' -> { reportId: 'daily_2026-04-12', index: 3 }; null if not parseable.
    function parseBaseId(base) {
        const m = /^(.+)_(\d+)$/.exec(String(base));
        if (!m) return null;
        return { reportId: m[1], index: Number(m[2]) };
    }

    function entriesOf(report) {
        return normalizeEntries(report && report.entries);
    }

    function signatureForId(rawReports, stableId) {
        const parsed = parseBaseId(stableId);
        if (!parsed || !rawReports) return null;
        const report = rawReports[parsed.reportId];
        if (!report) return null;
        const entries = entriesOf(report);
        if (parsed.index >= entries.length) return null;
        return taskSignature(entries[parsed.index]);
    }

    function toPlainObject(categorizations) {
        if (categorizations instanceof Map) return Object.fromEntries(categorizations.entries());
        return categorizations && typeof categorizations === 'object' ? categorizations : {};
    }

    /*
     * Returns { remove: string[], set: {key: value} } - never mutates its inputs.
     * Rules (per base id):
     *  1. unparseable, or its report is not in rawReports        -> untouched
     *  2. report is 'no-work'                                     -> remove all its keys
     *  3. report has no entries (and is not 'no-work')            -> untouched
     *  4. stored _sig differs from the task now at that index, or the index no longer exists:
     *       move all keys to the single task in the same report with that signature
     *       (only if exactly one such task, its slot is free, and nothing else moves there);
     *       otherwise remove all keys
     *  5. no _sig and the task exists                             -> keep, adopt current signature
     *  6. only a _sig key and nothing else                        -> remove
     */
    function planCategorizationCleanup(rawReports, categorizations) {
        const cats = toPlainObject(categorizations);
        const reports = rawReports && typeof rawReports === 'object' ? rawReports : {};
        const remove = [];
        const set = {};
        const stats = { removed: 0, moved: 0, adopted: 0 };   // counted in categorizations (bases), not keys

        // group keys by base id
        const groups = new Map();
        Object.keys(cats).forEach(key => {
            const { base, suffix } = splitKey(key);
            if (!groups.has(base)) groups.set(base, {});
            groups.get(base)[suffix] = key;
        });

        const kept = new Set();          // bases that keep their categorization in place
        const adopted = new Set();       // kept legacy bases (no _sig) - unverified, see rule 4
        const displaced = [];            // { base, keys, parsed, storedSig }

        groups.forEach((keysBySuffix, base) => {
            const keys = Object.values(keysBySuffix);
            const parsed = parseBaseId(base);
            if (!parsed) { kept.add(base); return; }                         // rule 1
            const report = Object.prototype.hasOwnProperty.call(reports, parsed.reportId) ? reports[parsed.reportId] : null;
            if (!report || typeof report !== 'object') { kept.add(base); return; } // rule 1

            const hasPayload = keys.some(k => splitKey(k).suffix !== SIG_SUFFIX);
            if (!hasPayload) { remove.push(...keys); return; }                 // rule 6

            if (report.workStatus === 'no-work') { remove.push(...keys); stats.removed++; return; } // rule 2

            const entries = entriesOf(report);
            if (entries.length === 0) { kept.add(base); return; }             // rule 3

            const sigKey = keysBySuffix[SIG_SUFFIX];
            // a _sig key that exists marks the categorization as signed, whatever its value;
            // a corrupt (non-string) value simply never matches, so it is never re-adopted
            const hasStoredSig = sigKey !== undefined;
            const storedSig = hasStoredSig ? cats[sigKey] : undefined;
            const exists = parsed.index < entries.length;
            const currentSig = exists ? taskSignature(entries[parsed.index]) : null;

            if (exists && hasStoredSig && storedSig === currentSig) { kept.add(base); return; }
            if (exists && !hasStoredSig) {                                     // rule 5
                kept.add(base);
                adopted.add(base);
                set[`${base}${SIG_SUFFIX}`] = currentSig;
                stats.adopted++;
                return;
            }
            displaced.push({ base, keys, parsed, storedSig: typeof storedSig === 'string' ? storedSig : null, entries }); // rule 4
        });

        // rule 4: decide moves, per (report, signature). The candidates are the tasks in the same
        // report with that signature whose slot is not kept by a valid categorization.
        //  - as many displaced categorizations as candidates -> pair them in order (deleting or
        //    inserting rows never changes the relative order of the remaining rows)
        //  - fewer candidates than displaced, and all displaced carry identical values -> every
        //    candidate gets that same value (no guessing which task gets what); the rest are removed
        //  - otherwise nothing moves (ambiguous - e.g. one categorization, two identical tasks) and
        //    they are removed: a categorization is never guessed onto one of several copies
        const byGroup = new Map();
        displaced.forEach(d => {
            d.target = null;
            if (d.storedSig == null) return;
            const gk = d.parsed.reportId + '\u0000' + d.storedSig;
            if (!byGroup.has(gk)) byGroup.set(gk, []);
            byGroup.get(gk).push(d);
        });
        const payloadOf = d => JSON.stringify(d.keys
            .filter(k => splitKey(k).suffix !== SIG_SUFFIX)
            .map(k => [splitKey(k).suffix, cats[k]])
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
        byGroup.forEach(group => {
            const { reportId } = group[0].parsed;
            const candidates = [];
            let legacyHolder = false;
            group[0].entries.forEach((e, i) => {
                if (taskSignature(e) !== group[0].storedSig) return;
                const b = `${reportId}_${i}`;
                if (adopted.has(b)) legacyHolder = true;
                if (!kept.has(b)) candidates.push(i);
            });
            // a same-signature task held by an unverified legacy categorization makes the
            // picture ambiguous (it may be the very task we are looking for) -> don't move
            if (candidates.length === 0 || legacyHolder) return;
            group.sort((a, b) => a.parsed.index - b.parsed.index);
            const sameValues = group.every(d => payloadOf(d) === payloadOf(group[0]));
            if (group.length !== candidates.length && !(sameValues && candidates.length < group.length)) return;
            const n = Math.min(group.length, candidates.length);
            for (let i = 0; i < n; i++) group[i].target = `${reportId}_${candidates[i]}`;
        });

        displaced.forEach(d => {
            remove.push(...d.keys);
            if (d.target) {
                d.keys.forEach(k => {
                    const { suffix } = splitKey(k);
                    set[`${d.target}${suffix}`] = cats[k];
                });
                if (d.target !== d.base) stats.moved++;
            } else {
                stats.removed++;
            }
        });

        // a key that is both removed (old occupant) and set (moved in) is a move-in: keep the set,
        // and don't re-write values that are already stored
        const finalRemove = remove.filter(k => !Object.prototype.hasOwnProperty.call(set, k));
        Object.keys(set).forEach(k => {
            if (Object.prototype.hasOwnProperty.call(cats, k) && cats[k] === set[k]) delete set[k];
        });
        return { remove: finalRemove, set, stats };
    }

    // Applies a plan to a Map in place and returns it.
    function applyPlanToMap(map, plan) {
        if (!(map instanceof Map) || !plan) return map;
        (plan.remove || []).forEach(k => map.delete(k));
        Object.entries(plan.set || {}).forEach(([k, v]) => map.set(k, v));
        return map;
    }

    // The same plan as a Firebase multi-path update payload (null deletes a key).
    function planToUpdatePayload(plan) {
        const payload = {};
        (plan.remove || []).forEach(k => { payload[k] = null; });
        Object.entries(plan.set || {}).forEach(([k, v]) => { payload[k] = v; });
        return payload;
    }

    function isPlanEmpty(plan) {
        return !plan || ((plan.remove || []).length === 0 && Object.keys(plan.set || {}).length === 0);
    }

    // Signatures for categorized tasks that don't have one yet (used right before saving).
    function missingSignatures(rawReports, categorizations) {
        const cats = toPlainObject(categorizations);
        const out = {};
        Object.keys(cats).forEach(key => {
            const { base, suffix } = splitKey(key);
            if (suffix === SIG_SUFFIX) return;
            const sigKey = `${base}${SIG_SUFFIX}`;
            if (Object.prototype.hasOwnProperty.call(cats, sigKey) || out[sigKey] !== undefined) return;
            const sig = signatureForId(rawReports, base);
            if (sig !== null) out[sigKey] = sig;
        });
        return out;
    }

    // Builds a rawReports-shaped object from the dashboard's loaded report list.
    function reportsArrayToObject(reportsArray) {
        const out = {};
        (reportsArray || []).forEach(r => { if (r && r.id) out[r.id] = r; });
        return out;
    }

    const api = {
        normalizeEntries,
        taskSignature,
        signatureForId,
        splitKey,
        parseBaseId,
        planCategorizationCleanup,
        applyPlanToMap,
        planToUpdatePayload,
        isPlanEmpty,
        missingSignatures,
        reportsArrayToObject
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.CategorizationCleanup = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
