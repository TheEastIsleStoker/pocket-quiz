/* Pocket Quiz v2.0 — Bundled IIFE for zero-server file:// and HTTP usage */
"use strict";
(() => {
  // src/types/index.ts
  var STORAGE_KEYS = {
    v1Stats: "portable_quiz_stats_v1",
    v1Prefs: "portable_quiz_prefs_v1",
    stats: "portable_quiz_stats_v2",
    prefs: "portable_quiz_prefs_v2",
    attemptLog: "portable_quiz_attempt_log_v2",
    activeSession: "portable_quiz_active_session_v2",
    sequentialCursors: "portable_quiz_sequential_cursors_v2",
    extraBanks: "portable_quiz_extra_banks_v2",
    snapshot: "portable_quiz_snapshot_v2",
    migration: "portable_quiz_migration_v2",
    receipts: "portable_quiz_receipts_v2",
    lastSavedAt: "portable_quiz_saved_v2",
    lastBackupAt: "portable_quiz_backup_v2"
  };
  var IDB_NAMES = {
    /** 旧版：仅存放导入的题库 */
    v1ExtraBanks: "PortableQuizExtraBanksDB",
    /** 新版：kv + extra_banks */
    v2: "PocketQuizV2DB"
  };
  var DAY_MS = 864e5;
  var SHORT_REVIEW_MS = 12 * 36e5;
  var DEFAULT_EASE_FACTOR = 2.5;
  var MIN_EASE_FACTOR = 1.3;
  var MAX_EASE_FACTOR = 3;
  var MAX_INTERVAL_DAYS = 180;
  var MAX_ATTEMPT_LOG = 5e3;
  var DEFAULT_DAILY_GOAL = 20;
  function makeQuestionKey(bankId, questionId) {
    return encodeURIComponent(String(bankId)) + "::" + encodeURIComponent(String(questionId));
  }
  function parseQuestionKey(key) {
    const raw = String(key ?? "");
    const idx = raw.indexOf("::");
    if (idx <= 0) return null;
    const bankId = raw.slice(0, idx);
    const questionId = raw.slice(idx + 2);
    if (!bankId || !questionId) return null;
    try {
      return { bankId: decodeURIComponent(bankId), questionId: decodeURIComponent(questionId) };
    } catch {
      return { bankId, questionId };
    }
  }
  var DEFAULT_USER_PREFS = {
    theme: "light",
    fontSize: "md",
    activeSubject: "",
    selectedBankIds: null,
    proofMode: "no_proof",
    selectedScopedCats: ["all"],
    selectedOriginTypes: ["all"],
    selectedTier: 10,
    smartWeight: true,
    shuffleOptions: false,
    autoNext: true,
    wbRevealAll: false,
    wbDrillTier: 10,
    dailyGoal: DEFAULT_DAILY_GOAL,
    examDurationMinutes: 60,
    examTier: "all",
    studyMode: "random",
    sequentialSkipMastered: false,
    sequentialOnlyUnseen: false,
    randomSkipMastered: false,
    randomOnlyUnseen: false
  };
  function createQuestionRecord(init = {}) {
    return {
      attempts: 0,
      rightCount: 0,
      wrongStreak: 0,
      rightStreak: 0,
      wbRightStreak: 0,
      totalWrong: 0,
      inWrongBook: false,
      wrongReason: "",
      graduatedCount: 0,
      addedAt: 0,
      lastPracticedAt: 0,
      nextReviewAt: 0,
      intervalDays: 0,
      easeFactor: DEFAULT_EASE_FACTOR,
      isFavorite: false,
      favoritedAt: 0,
      manualMastered: false,
      note: "",
      fingerprint: void 0,
      ...init
    };
  }

  // src/domain/spaced-repetition.ts
  function applyAttempt(record2, outcome, nowMs) {
    const previous = { ...record2 };
    const next = { ...record2 };
    next.attempts = record2.attempts + 1;
    next.lastPracticedAt = nowMs;
    let graduatedThisTurn = false;
    let autoAddedThisTurn = false;
    const ease = Number.isFinite(record2.easeFactor) && record2.easeFactor > 0 ? record2.easeFactor : DEFAULT_EASE_FACTOR;
    if (outcome === "right") {
      next.rightCount = record2.rightCount + 1;
      next.rightStreak = record2.rightStreak + 1;
      if (!record2.inWrongBook && record2.wrongStreak > 0) {
        next.wrongStreak = Math.max(0, record2.wrongStreak - 1);
      }
      if (record2.inWrongBook) {
        next.wbRightStreak = record2.wbRightStreak + 1;
        if (next.wbRightStreak >= 2) {
          next.inWrongBook = false;
          next.wrongStreak = 0;
          next.wbRightStreak = 0;
          next.wrongReason = "";
          next.graduatedCount = record2.graduatedCount + 1;
          graduatedThisTurn = true;
        }
      }
      const interval = Number.isFinite(record2.intervalDays) ? record2.intervalDays : 0;
      if (interval <= 0) {
        next.intervalDays = 1;
      } else if (interval < 6) {
        next.intervalDays = 6;
      } else {
        next.intervalDays = Math.min(MAX_INTERVAL_DAYS, Math.round(interval * ease));
      }
      next.easeFactor = Math.min(MAX_EASE_FACTOR, +(ease + 0.08).toFixed(2));
      next.nextReviewAt = nowMs + next.intervalDays * DAY_MS;
    } else {
      next.totalWrong = record2.totalWrong + 1;
      next.wrongStreak = record2.wrongStreak + 1;
      next.rightStreak = 0;
      next.wbRightStreak = 0;
      next.manualMastered = false;
      next.intervalDays = 1;
      next.easeFactor = Math.max(MIN_EASE_FACTOR, +(ease - 0.2).toFixed(2));
      next.nextReviewAt = nowMs + SHORT_REVIEW_MS;
      if (next.wrongStreak >= 2 && !record2.inWrongBook) {
        next.inWrongBook = true;
        next.wrongReason = "auto";
        next.addedAt = nowMs;
        autoAddedThisTurn = true;
      }
    }
    return { record: next, previous, graduatedThisTurn, autoAddedThisTurn };
  }
  function isDueForReview(rec, nowMs) {
    if (!rec) return false;
    if (rec.manualMastered && !rec.inWrongBook) return false;
    if (rec.attempts <= 0) return false;
    if (rec.nextReviewAt > 0 && rec.nextReviewAt <= nowMs) return true;
    if (rec.inWrongBook && nowMs - rec.lastPracticedAt >= SHORT_REVIEW_MS) return true;
    return false;
  }
  function getMasteryStatus(rec, nowMs) {
    if (!rec) return "unseen";
    if (rec.inWrongBook) return "wrongbook";
    if (rec.manualMastered) return "mastered";
    if (rec.attempts <= 0) return "unseen";
    if (isDueForReview(rec, nowMs)) return "due";
    if (rec.wrongStreak >= 1) return "shaky";
    if (rec.rightStreak >= 3 && rec.rightCount >= 3 && rec.wrongStreak === 0) return "mastered";
    return "learning";
  }

  // src/storage/backend.ts
  var fields = ["stats", "prefs", "attemptLog", "activeSession", "sequentialCursors", "extraBanks"];
  var allKeys = [...fields, "migration", "receipts", "lastSavedAt", "lastBackupAt"];
  var PayloadError = class extends Error {
    constructor(reason, key) {
      super(`${key}：${reason === "CORRUPT" ? "存档损坏" : "版本不受支持"}，已停止写入，请导出原始数据检查。`);
      this.reason = reason;
    }
  };
  function parseStored(key, value) {
    if (value === void 0 || value === null) return void 0;
    if (typeof value !== "string") throw new PayloadError("CORRUPT", key);
    try {
      return JSON.parse(value);
    } catch {
      throw new PayloadError("CORRUPT", key);
    }
  }
  function localBackend(ls) {
    let memory = null;
    const read = () => ls ? ls.getItem(STORAGE_KEYS.snapshot) : memory;
    function legacy() {
      const raw = {};
      if (ls) for (const key of allKeys) raw[key] = ls.getItem(STORAGE_KEYS[key]);
      return raw;
    }
    function load() {
      const snapshot2 = read();
      if (snapshot2 === null) {
        const raw = legacy();
        for (const key of allKeys) raw[key] = parseStored(key, raw[key]);
        return raw;
      }
      const value = parseStored(STORAGE_KEYS.snapshot, snapshot2);
      if (!value || typeof value !== "object" || !("version" in value)) throw new PayloadError("CORRUPT", STORAGE_KEYS.snapshot);
      if (value.version !== 2) throw new PayloadError("UNSUPPORTED_VERSION", STORAGE_KEYS.snapshot);
      if (!("data" in value) || !value.data || typeof value.data !== "object" || Array.isArray(value.data)) {
        throw new PayloadError("CORRUPT", STORAGE_KEYS.snapshot);
      }
      return value.data;
    }
    return {
      async dump() {
        return { snapshot: read(), legacy: legacy() };
      },
      async transaction(keys, write, change) {
        const run = () => {
          const data2 = load();
          const { result, set, putBanks } = change(data2);
          if (set || putBanks) {
            Object.assign(data2, set);
            if (putBanks) {
              const banks = new Map((data2.extraBanks ?? []).map((b) => [b.bankId, b]));
              for (const bank of putBanks) banks.set(bank.bankId, bank);
              data2.extraBanks = [...banks.values()];
            }
            const encoded = JSON.stringify({ version: 2, data: data2 });
            if (ls) ls.setItem(STORAGE_KEYS.snapshot, encoded);
            else memory = encoded;
          }
          return result;
        };
        if (ls && write && typeof globalThis.location !== "undefined" && typeof globalThis.navigator?.locks?.request === "function") {
          return navigator.locks.request(STORAGE_KEYS.snapshot, run);
        }
        return run();
      }
    };
  }
  function openDatabase(factory, legacy = false) {
    return new Promise((resolve, reject) => {
      const request = legacy ? factory.open(IDB_NAMES.v1ExtraBanks) : factory.open(IDB_NAMES.v2, 1);
      let cancelled = false;
      request.onblocked = () => {
        cancelled = true;
        reject(new DOMException("数据库被其他页面占用，请关闭后刷新。", "VersionError"));
      };
      request.onupgradeneeded = () => {
        if (legacy || cancelled) {
          request.transaction.abort();
          resolve(null);
          return;
        }
        const db = request.result;
        db.createObjectStore("kv");
        db.createObjectStore("extra_banks", { keyPath: "bankId" });
      };
      request.onsuccess = () => cancelled ? request.result.close() : resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function legacyBanks(factory) {
    const db = await openDatabase(factory, true);
    if (!db) return [];
    try {
      if (!db.objectStoreNames.contains("extra_banks")) throw new PayloadError("CORRUPT", IDB_NAMES.v1ExtraBanks);
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("extra_banks", "readonly");
        const request = tx.objectStore("extra_banks").getAll();
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error ?? new DOMException("旧题库读取中止", "AbortError"));
      });
    } finally {
      db.close();
    }
  }
  function indexedBackend(db) {
    function transaction(keys, write, change, dump = false) {
      return new Promise((resolve, reject) => {
        const stores = write || keys.includes("extraBanks") ? ["kv", "extra_banks"] : ["kv"];
        const tx = db.transaction(stores, write ? "readwrite" : "readonly");
        const kv = tx.objectStore("kv");
        const raw = {};
        let pending = keys.length;
        let result;
        let failure2;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure2 ?? tx.error ?? new DOMException("存储事务已中止", "AbortError"));
        function apply() {
          try {
            if (!dump) for (const key of keys) {
              if (key !== "extraBanks") raw[key] = parseStored(key, raw[key]);
            }
            const update = change(raw);
            result = update.result;
            if (update.set) for (const key of Object.keys(update.set)) {
              const value = update.set[key];
              if (key === "extraBanks") {
                const store = tx.objectStore("extra_banks");
                store.clear();
                for (const bank of update.set.extraBanks) store.put(bank);
              } else if (value === null) kv.delete(STORAGE_KEYS[key]);
              else kv.put(JSON.stringify(value), STORAGE_KEYS[key]);
            }
            if (update.putBanks) {
              const store = tx.objectStore("extra_banks");
              for (const bank of update.putBanks) store.put(bank);
            }
          } catch (error) {
            failure2 = error;
            tx.abort();
          }
        }
        if (!pending) apply();
        for (const key of keys) {
          const request = key === "extraBanks" ? tx.objectStore("extra_banks").getAll() : kv.get(STORAGE_KEYS[key]);
          request.onsuccess = () => {
            raw[key] = request.result;
            if (!--pending) apply();
          };
        }
      });
    }
    return { transaction, dump: () => transaction(allKeys, false, (result) => ({ result }), true) };
  }

  // src/domain/fingerprint.ts
  var FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
  var FNV_PRIME = 0x100000001b3n;
  var MASK_64 = 0xffffffffffffffffn;
  var FULLWIDTH_PUNCTUATION = {
    "，": ",",
    "。": ".",
    "；": ";",
    "：": ":",
    "！": "!",
    "？": "?",
    "（": "(",
    "）": ")",
    "【": "[",
    "】": "]",
    "“": '"',
    "”": '"',
    "‘": "'",
    "’": "'"
  };
  function fnv1a64(input) {
    const text = typeof input === "string" ? input : String(input ?? "");
    const bytes = new TextEncoder().encode(text);
    let hash = FNV_OFFSET_BASIS;
    for (let i = 0; i < bytes.length; i++) {
      hash ^= BigInt(bytes[i]);
      hash = hash * FNV_PRIME & MASK_64;
    }
    return hash.toString(16).padStart(16, "0");
  }
  function normalizeForFingerprint(text) {
    return text.trim().replace(/\s+/gu, " ").replace(/[，。；：！？（）【】“”‘’]/gu, (ch) => FULLWIDTH_PUNCTUATION[ch]);
  }
  function computeFingerprint(q) {
    const content = q.kind === "proof" || q.kind === void 0 && (q.keyIdea !== void 0 || q.proofSteps !== void 0) ? [normalizeForFingerprint(q.keyIdea ?? ""), q.proofSteps?.map(normalizeForFingerprint) ?? []] : [
      q.options?.map(({ id, text }) => [id ?? "", normalizeForFingerprint(text)]).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0) ?? [],
      q.correctOptionIds ? [...q.correctOptionIds].sort() : []
    ];
    return "v2:" + fnv1a64(JSON.stringify([
      q.kind,
      q.mode,
      normalizeForFingerprint(q.stem),
      content,
      q.images ?? [],
      q.explanationImages ?? []
    ]));
  }
  function legacyFingerprint(q) {
    const normalize = (text) => text.replace(/[\s，。、；：？！“”‘’（）《》【】…—,.;:?!"'()[\]{}]/gu, "").toLowerCase();
    const options = q.kind === "choice" ? q.options.map((o) => normalize(o.text)).sort() : [];
    return fnv1a64([normalize(q.stem), ...options].join(""));
  }
  function reconcileBankStats(bank, stats) {
    return reconcile([bank], stats, true);
  }
  function reconcile(banks, stats, isolate) {
    const report2 = { preserved: 0, migrated: 0, orphaned: 0, ambiguous: 0, conflicts: 0 };
    const records = /* @__PURE__ */ new Map();
    for (const bank of banks) records.set(bank.bankId, /* @__PURE__ */ new Set());
    for (const key of Object.keys(stats)) {
      const parsed = parseQuestionKey(key);
      if (parsed && stats[key]) records.get(parsed.bankId)?.add(key);
    }
    const moves = /* @__PURE__ */ new Map();
    const upgrades = /* @__PURE__ */ new Map();
    for (const bank of banks) {
      const displaced = records.get(bank.bankId);
      if (!displaced.size) continue;
      const reserved = /* @__PURE__ */ new Set();
      const targets = /* @__PURE__ */ new Map();
      const current = /* @__PURE__ */ new Set();
      for (const q of bank.questions) {
        const key = makeQuestionKey(bank.bankId, q.id);
        current.add(key);
        const fp = computeFingerprint(q);
        const record2 = stats[key];
        const old = record2?.fingerprint;
        if (record2 && (!old || old === fp || /^[0-9a-f]{16}$/.test(old) && old === legacyFingerprint(q))) {
          report2.preserved++;
          displaced.delete(key);
          reserved.add(fp);
          if (isolate && old !== fp) upgrades.set(key, fp);
        } else {
          targets.set(fp, targets.has(fp) ? null : key);
        }
      }
      const sources2 = /* @__PURE__ */ new Map();
      for (const key of displaced) {
        const fp = stats[key].fingerprint;
        if (fp) sources2.set(fp, (sources2.get(fp) ?? 0) + 1);
      }
      for (const key of displaced) {
        const fp = stats[key].fingerprint;
        const target = fp ? targets.get(fp) : void 0;
        if (target === void 0) {
          if (fp && reserved.has(fp)) report2.conflicts++;
          else report2.orphaned++;
        } else if (target === null || sources2.get(fp) !== 1) {
          report2.ambiguous++;
        } else {
          moves.set(key, target);
          report2.migrated++;
          continue;
        }
        if (isolate && current.has(key)) {
          const base = `~orphan:${parseQuestionKey(key).questionId}`;
          let archive = makeQuestionKey(bank.bankId, base);
          let suffix = 1;
          while (stats[archive] || current.has(archive)) {
            archive = makeQuestionKey(bank.bankId, `${base}:${suffix++}`);
          }
          current.add(archive);
          moves.set(key, archive);
        }
      }
    }
    if (!isolate && moves.size) {
      const predecessors = /* @__PURE__ */ new Map();
      for (const [from, to] of moves) predecessors.set(to, from);
      for (const end of predecessors.keys()) {
        if (!stats[end] || moves.has(end)) continue;
        let from = predecessors.get(end);
        while (from && moves.delete(from)) {
          report2.migrated--;
          report2.conflicts++;
          from = predecessors.get(from);
        }
      }
    }
    const changed = moves.size > 0 || upgrades.size > 0;
    const next = changed || !isolate ? { ...stats } : stats;
    for (const key of moves.keys()) delete next[key];
    for (const [from, to] of moves) next[to] = stats[from];
    for (const [key, fingerprint] of upgrades) next[key] = { ...stats[key], fingerprint };
    return { stats: next, report: report2, changed };
  }

  // src/domain/json-repair.ts
  var AMBIGUOUS_ESCAPES = {
    b: true,
    f: true,
    n: true,
    r: true,
    t: true
  };
  var LATEX_COMMANDS_BY_ESCAPE = {
    // \b：\bar \begin \beta \big 系列 \binom …
    b: {
      bar: true,
      bars: true,
      begin: true,
      beta: true,
      between: true,
      bf: true,
      big: true,
      bigcap: true,
      bigcirc: true,
      bigcup: true,
      bigg: true,
      biggl: true,
      biggm: true,
      biggr: true,
      bigl: true,
      bigm: true,
      bign: true,
      bigr: true,
      bigsqcup: true,
      bigtriangledown: true,
      bigtriangleup: true,
      biguplus: true,
      bigvee: true,
      bigwedge: true,
      binom: true,
      bmod: true,
      boxed: true,
      boxedast: true,
      boxdot: true,
      boxminus: true,
      boxplus: true,
      boxtimes: true
    },
    // \f：\frac \forall …
    f: {
      fallback: true,
      fbox: true,
      forall: true,
      frac: true,
      frown: true
    },
    // \n：\nabla \ne \neq \neg \not \notin \nu \nexists \nsubseteq …
    n: {
      nabla: true,
      nearrow: true,
      neg: true,
      ne: true,
      neq: true,
      neqs: true,
      nexists: true,
      ni: true,
      nmid: true,
      nparallel: true,
      nprec: true,
      npreceq: true,
      nRightarrow: true,
      nrightarrow: true,
      nshortmid: true,
      nshortparallel: true,
      nsubseteq: true,
      nsubseteqq: true,
      nsucc: true,
      nsucceq: true,
      nsupseteq: true,
      nsupseteqq: true,
      nth: true,
      nu: true,
      nwarrow: true,
      not: true,
      notin: true
    },
    // \r：\right \rho \rightarrow …
    r: {
      rangle: true,
      rceil: true,
      rho: true,
      right: true,
      rightarrow: true,
      rightleftharpoons: true,
      rightharpoon: true,
      rightharpoondown: true,
      rightharpoonup: true,
      rightleftarrows: true,
      rightsquigarrow: true,
      righttriangle: true,
      rmid: true,
      rtimes: true,
      rvert: true
    },
    // \t：\times \tan \tanh \to \text \tfrac \theta \top …
    t: {
      tan: true,
      tanh: true,
      text: true,
      textbf: true,
      textbi: true,
      textit: true,
      textnormal: true,
      textsf: true,
      texttt: true,
      textup: true,
      tfrac: true,
      therefore: true,
      theta: true,
      thetasym: true,
      thickapprox: true,
      thicksim: true,
      times: true,
      to: true,
      top: true,
      triangle: true,
      triangleright: true,
      trianglerighteq: true,
      triangleq: true
    }
  };
  function isAsciiLetter(ch) {
    return ch >= "a" && ch <= "z" || ch >= "A" && ch <= "Z";
  }
  function readAsciiWord(text, start) {
    let end = start;
    while (end < text.length && isAsciiLetter(text[end])) end++;
    return text.slice(start, end);
  }
  function repairLatexEscapesInJson(jsonStr) {
    const src = typeof jsonStr === "string" ? jsonStr : String(jsonStr ?? "");
    const n = src.length;
    let out = "";
    let inString = false;
    let i = 0;
    while (i < n) {
      const ch = src[i];
      if (!inString) {
        if (ch === '"') inString = true;
        out += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        i++;
        continue;
      }
      if (ch === "\\") {
        const next = i + 1 < n ? src[i + 1] : "";
        if (next === "") {
          out += "\\\\";
          i++;
          continue;
        }
        if (next === '"' || next === "\\" || next === "/") {
          out += "\\" + next;
          i += 2;
          continue;
        }
        if (next === "u") {
          const hex = src.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += src.slice(i, i + 6);
            i += 6;
            continue;
          }
          out += "\\\\";
          i++;
          continue;
        }
        if (AMBIGUOUS_ESCAPES[next] === true) {
          const command = readAsciiWord(src, i + 1);
          if (LATEX_COMMANDS_BY_ESCAPE[next]?.[command] === true) {
            out += "\\\\";
            i++;
            continue;
          }
          out += "\\" + next;
          i += 2;
          continue;
        }
        if (isAsciiLetter(next)) {
          out += "\\\\";
          i++;
          continue;
        }
        out += "\\\\";
        i++;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code === 8) {
        out += "\\b";
        i++;
        continue;
      }
      if (code === 9) {
        out += "\\t";
        i++;
        continue;
      }
      if (code === 10) {
        out += "\\n";
        i++;
        continue;
      }
      if (code === 12) {
        out += "\\f";
        i++;
        continue;
      }
      if (code === 13) {
        out += "\\r";
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }
  function detectControlArtifacts(text) {
    const src = typeof text === "string" ? text : String(text ?? "");
    const artifacts = /* @__PURE__ */ new Set();
    for (let i = 0; i < src.length; i++) {
      const code = src.charCodeAt(i);
      if (code === 12) artifacts.add("\\f");
      else if (code === 8) artifacts.add("\\b");
      else if (code === 9) {
        const next = src[i + 1];
        if (next !== void 0 && isAsciiLetter(next)) artifacts.add("\\t");
      }
    }
    const trimmed = src.replace(/^﻿/, "").trim();
    const jsonLike = trimmed.startsWith("{") || trimmed.startsWith("[");
    if (jsonLike) {
      let inString = false;
      let i = 0;
      while (i < src.length) {
        const ch = src[i];
        if (!inString) {
          if (ch === '"') inString = true;
          i++;
          continue;
        }
        if (ch === '"') {
          inString = false;
          i++;
          continue;
        }
        if (ch === "\\") {
          const next = i + 1 < src.length ? src[i + 1] : "";
          if (next === '"' || next === "\\" || next === "/") {
            i += 2;
            continue;
          }
          if (next === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
            i += 6;
            continue;
          }
          if (AMBIGUOUS_ESCAPES[next] === true && LATEX_COMMANDS_BY_ESCAPE[next]?.[readAsciiWord(src, i + 1)] === true) {
            artifacts.add("\\" + next);
          }
          i++;
          continue;
        }
        i++;
      }
    } else {
      for (let i = 0; i < src.length; i++) {
        if (src[i] !== "\\") continue;
        const next = src[i + 1];
        if (next !== "f" && next !== "b" && next !== "t") continue;
        const after = src[i + 2];
        if (after !== void 0 && isAsciiLetter(after)) continue;
        artifacts.add("\\" + next);
      }
    }
    return [...artifacts];
  }
  function validateLatexBraces(text) {
    const src = typeof text === "string" ? text : String(text ?? "");
    let openCount = 0;
    let closeCount = 0;
    let mismatched = false;
    const stack = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") {
        openCount++;
        stack.push(i);
        i++;
        continue;
      }
      if (ch === "}") {
        closeCount++;
        if (stack.length === 0) mismatched = true;
        else stack.pop();
        i++;
        continue;
      }
      i++;
    }
    return {
      balanced: openCount === closeCount && !mismatched && stack.length === 0,
      openCount,
      closeCount
    };
  }
  function collectValueArtifacts(value) {
    const artifacts = /* @__PURE__ */ new Set();
    const walk = (node) => {
      if (typeof node === "string") {
        for (let i = 0; i < node.length; i++) {
          const code = node.charCodeAt(i);
          if (code === 12) artifacts.add("\\f");
          else if (code === 8) artifacts.add("\\b");
          else if (code === 9) {
            const next = node[i + 1];
            if (next !== void 0 && isAsciiLetter(next)) artifacts.add("\\t");
          }
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (node && typeof node === "object") {
        for (const key of Object.keys(node)) {
          walk(node[key]);
        }
      }
    };
    walk(value);
    return [...artifacts];
  }
  function buildParseError(err, text) {
    const raw = err instanceof Error ? err.message : String(err);
    const reason = raw.replace(/\s*\(line \d+ column \d+\)\s*$/, "").trim();
    let line = 1;
    const match = /position (\d+)/.exec(raw);
    if (match) {
      const pos = Number(match[1]);
      if (Number.isFinite(pos) && pos >= 0) {
        line = 1;
        const limit = Math.min(pos, text.length);
        for (let i = 0; i < limit; i++) {
          if (text[i] === "\n") line++;
        }
      }
    }
    return new Error(`题库 JSON 解析失败：${reason}（第 ${line} 行附近）`);
  }
  function parseBankJsonInternal(rawText) {
    const cleaned = String(rawText ?? "").replace(/^﻿/, "").trim();
    if (!cleaned) {
      const error = new Error("题库 JSON 解析失败：内容为空（第 1 行附近）");
      return { data: void 0, repaired: false, artifacts: ["题库内容为空"], error };
    }
    let direct;
    try {
      direct = JSON.parse(cleaned);
    } catch (err) {
      const repairedText2 = repairLatexEscapesInJson(cleaned);
      try {
        const fixed = JSON.parse(repairedText2);
        const artifacts2 = detectControlArtifacts(cleaned);
        if (artifacts2.length === 0) {
          artifacts2.push(err instanceof Error ? err.message : String(err));
        }
        return { data: fixed, repaired: repairedText2 !== cleaned, artifacts: artifacts2 };
      } catch (repairErr) {
        const error = buildParseError(repairErr, repairedText2);
        return {
          data: void 0,
          repaired: false,
          artifacts: [error.message],
          error
        };
      }
    }
    const artifacts = [.../* @__PURE__ */ new Set([...collectValueArtifacts(direct), ...detectControlArtifacts(cleaned)])];
    if (artifacts.length === 0) {
      return { data: direct, repaired: false, artifacts: [] };
    }
    const repairedText = repairLatexEscapesInJson(cleaned);
    if (repairedText === cleaned) {
      return { data: direct, repaired: false, artifacts };
    }
    try {
      const fixed = JSON.parse(repairedText);
      return { data: fixed, repaired: true, artifacts };
    } catch {
      return { data: direct, repaired: false, artifacts };
    }
  }
  function parseBankJsonSafely(rawText) {
    const outcome = parseBankJsonInternal(rawText);
    if (outcome.data === void 0) {
      throw outcome.error ?? new Error(`题库 JSON 解析失败：${outcome.artifacts[0] ?? "未知原因"}`);
    }
    return outcome.data;
  }

  // src/domain/bank-normalizer.ts
  var FORBIDDEN_JUMP_WORDS = [
    "显然",
    "易得",
    "不难看出",
    "容易看出",
    "众所周知"
  ];
  var OPTION_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  var DEFAULT_CATEGORY = "默认章节";
  var DEFAULT_BANK_VERSION = "1.0.0";
  var DEFAULT_BANK_SOURCE = "catalog";
  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }
  function toStr(value) {
    if (value === null || value === void 0) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
  }
  function toStringArray(value) {
    if (!Array.isArray(value)) return [];
    return value.map((item) => toStr(item));
  }
  function toImageList(value) {
    if (!Array.isArray(value)) return void 0;
    const out = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      out.push(trimmed);
    }
    return out.length ? out : void 0;
  }
  function normalizeIssues(rawIssues) {
    if (!Array.isArray(rawIssues)) return [];
    const out = [];
    for (const item of rawIssues) {
      if (typeof item === "string") {
        const message2 = item.trim();
        if (!message2) continue;
        out.push({ code: "legacy", message: message2, severity: "warning" });
        continue;
      }
      if (!isPlainObject(item)) continue;
      const code = toStr(item.code).trim() || "legacy";
      const message = toStr(item.message).trim();
      const questionId = toStr(item.questionId).trim();
      const rawSeverity = toStr(item.severity).trim();
      const severity = rawSeverity === "info" || rawSeverity === "warning" || rawSeverity === "error" ? rawSeverity : "warning";
      const issue = { code, message, severity };
      if (questionId) issue.questionId = questionId;
      out.push(issue);
    }
    return out;
  }
  function baseNameWithoutExt(fileName) {
    return fileName.replace(/\.json$/i, "");
  }
  function assignQuestionIds(rawQuestions) {
    const explicitIds = rawQuestions.map((item) => {
      if (!isPlainObject(item)) return null;
      return toStr(item.id).trim() || null;
    });
    const explicitIdSet = /* @__PURE__ */ new Set();
    for (const id of explicitIds) {
      if (id) explicitIdSet.add(id);
    }
    const used = /* @__PURE__ */ new Set();
    const result = explicitIds.map((explicit) => {
      if (!explicit) return null;
      if (!used.has(explicit)) {
        used.add(explicit);
        return explicit;
      }
      const base = explicit;
      let suffix = 2;
      let candidate = `${base}_${suffix}`;
      while (used.has(candidate) || explicitIdSet.has(candidate)) {
        suffix += 1;
        candidate = `${base}_${suffix}`;
      }
      used.add(candidate);
      return candidate;
    });
    rawQuestions.forEach((item, index) => {
      if (result[index]) return;
      let seq = index + 1;
      let candidate = `Q${String(seq).padStart(3, "0")}`;
      while (used.has(candidate) || explicitIdSet.has(candidate)) {
        seq += 1;
        candidate = `Q${String(seq).padStart(3, "0")}`;
      }
      used.add(candidate);
      result[index] = candidate;
    });
    return result.map((id, index) => id ?? `Q${String(index + 1).padStart(3, "0")}`);
  }
  function parseOptions(rawOptions, context) {
    const options = [];
    if (Array.isArray(rawOptions)) {
      rawOptions.forEach((item, index) => {
        const letter = OPTION_LETTERS[index] ?? String(index + 1);
        if (isPlainObject(item)) {
          const rawId = toStr(item.id ? item.id : item.key).trim().toUpperCase();
          options.push({
            id: rawId || letter,
            text: toStr(item.text).trim()
          });
        } else {
          options.push({ id: letter, text: toStr(item).trim() });
        }
      });
    } else if (isPlainObject(rawOptions)) {
      for (const key of Object.keys(rawOptions)) {
        const id = key.trim().toUpperCase();
        if (!id) continue;
        options.push({ id, text: toStr(rawOptions[key]).trim() });
      }
    }
    if (options.length < 2) {
      throw new Error(`${context} 选项不足 2 个`);
    }
    const seen = /* @__PURE__ */ new Set();
    for (const opt of options) {
      if (seen.has(opt.id)) {
        throw new Error(`${context} 存在重复选项 ID: ${opt.id}`);
      }
      seen.add(opt.id);
    }
    return options;
  }
  function pickAnswerSource(primary, fallback) {
    if (Array.isArray(primary)) {
      return primary.length ? primary : fallback;
    }
    if (typeof primary === "string") {
      return primary.trim() ? primary : fallback;
    }
    return primary ?? fallback;
  }
  function parseCorrectOptionIds(rawCorrect, options, context) {
    const validIds = new Set(options.map((opt) => opt.id));
    const collected = [];
    if (Array.isArray(rawCorrect)) {
      for (const item of rawCorrect) {
        const id = toStr(item).trim().toUpperCase();
        if (id) collected.push(id);
      }
    } else if (typeof rawCorrect === "string") {
      const compact = rawCorrect.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (validIds.has(compact)) {
        collected.push(compact);
      } else {
        for (const ch of compact) collected.push(ch);
      }
    }
    const deduped = [];
    const seen = /* @__PURE__ */ new Set();
    for (const id of collected) {
      if (!validIds.has(id)) {
        throw new Error(`${context} 正确答案引用了不存在的选项: ${id}`);
      }
      if (seen.has(id)) continue;
      seen.add(id);
      deduped.push(id);
    }
    if (!deduped.length) {
      throw new Error(`${context} 正确答案为空`);
    }
    return deduped;
  }
  function normalizeAndValidateBank(rawBank, fileName, sourceType, forcedBankId) {
    if (!isPlainObject(rawBank) || !Array.isArray(rawBank.questions)) {
      throw new Error(`文件 [${toStr(fileName)}] 缺少顶层 questions 数组`);
    }
    const cleanRelPath = toStr(fileName).replace(/\\/g, "/");
    const baseFileLabel = baseNameWithoutExt(cleanRelPath.split("/").pop() ?? "");
    const pathParts = cleanRelPath.split("/");
    const inferredSubject = pathParts.length > 1 ? (pathParts[0] ?? "").trim() : "";
    const bankId = toStr(forcedBankId).trim() || toStr(rawBank.bankId).trim() || baseFileLabel.trim();
    const subject2 = toStr(rawBank.subject).trim() || inferredSubject;
    const title = toStr(rawBank.title).trim() || baseFileLabel;
    const description = toStr(rawBank.description).trim();
    const rawQuestions = rawBank.questions;
    const questionIds = assignQuestionIds(rawQuestions);
    const questions = [];
    rawQuestions.forEach((rawQ, index) => {
      const qId = questionIds[index] ?? `Q${String(index + 1).padStart(3, "0")}`;
      const context = `题库 [${title}] 第 ${index + 1} 题 (${qId})`;
      if (!isPlainObject(rawQ)) {
        throw new Error(`${context} 题目数据非法`);
      }
      const stem2 = (toStr(rawQ.stem) || toStr(rawQ.question)).trim();
      if (!stem2) {
        throw new Error(`${context} 题干为空`);
      }
      const kind = rawQ.kind === "proof" ? "proof" : "choice";
      const originType = toStr(rawQ.originType).trim() || (kind === "proof" ? "证明题" : "选择题");
      const category = toStr(rawQ.category).trim() || DEFAULT_CATEGORY;
      const tags = toStringArray(rawQ.tags);
      const sourceRef = toStr(rawQ.sourceRef).trim();
      const images = toImageList(rawQ.images);
      const explanationImages = toImageList(rawQ.explanationImages);
      if (kind === "proof") {
        let proofSteps = [];
        if (Array.isArray(rawQ.proofSteps)) {
          proofSteps = toStringArray(rawQ.proofSteps);
        } else if (rawQ.solution) {
          proofSteps = toStr(rawQ.solution).split("\n").map((line) => line.trim()).filter(Boolean);
        }
        let checkPoints = [];
        if (Array.isArray(rawQ.checkPoints)) {
          checkPoints = toStringArray(rawQ.checkPoints);
        } else if (Array.isArray(rawQ.rubric)) {
          checkPoints = toStringArray(rawQ.rubric);
        }
        const question2 = {
          id: qId,
          bankId,
          bankTitle: title,
          orderIndex: index,
          kind: "proof",
          mode: "proof",
          originType,
          category,
          tags,
          sourceRef,
          stem: stem2,
          keyIdea: toStr(rawQ.keyIdea).trim(),
          proofSteps,
          checkPoints,
          ...images ? { images } : {},
          ...explanationImages ? { explanationImages } : {}
        };
        question2.fingerprint = computeFingerprint(question2);
        questions.push(question2);
        return;
      }
      const options = parseOptions(rawQ.options, context);
      const rawCorrect = pickAnswerSource(rawQ.correctOptionIds, rawQ.answer);
      const correctOptionIds = parseCorrectOptionIds(rawCorrect, options, context);
      const mode = rawQ.mode === "multiple" || correctOptionIds.length > 1 ? "multiple" : "single";
      const solution = toStr(rawQ.solution).trim();
      const explanation2 = toStr(rawQ.explanation).trim();
      const question = {
        id: qId,
        bankId,
        bankTitle: title,
        orderIndex: index,
        kind: "choice",
        mode,
        originType,
        category,
        tags,
        sourceRef,
        stem: stem2,
        options,
        correctOptionIds,
        ...solution ? { solution } : {},
        explanation: explanation2,
        ...images ? { images } : {},
        ...explanationImages ? { explanationImages } : {}
      };
      question.fingerprint = computeFingerprint(question);
      questions.push(question);
    });
    return {
      bankId,
      bankVersion: toStr(rawBank.bankVersion).trim() || DEFAULT_BANK_VERSION,
      subject: subject2,
      title,
      baseTitle: title,
      description,
      fileName: cleanRelPath || toStr(fileName),
      source: sourceType ?? DEFAULT_BANK_SOURCE,
      questions,
      issues: normalizeIssues(rawBank.issues),
      rawObject: rawBank
    };
  }
  function disambiguateDuplicateBanks(banks) {
    const list = Array.isArray(banks) ? banks.slice() : [];
    const usedBankIds = /* @__PURE__ */ new Set();
    const reservedBankIds = /* @__PURE__ */ new Set();
    for (const bank of list) {
      if (!bank) continue;
      const id = toStr(bank.bankId).trim();
      if (id) reservedBankIds.add(id);
    }
    for (const bank of list) {
      if (!bank) continue;
      const original = toStr(bank.bankId).trim();
      let finalId = original;
      if (usedBankIds.has(finalId)) {
        let suffix = 2;
        let candidate = `${original}-${suffix}`;
        while (usedBankIds.has(candidate) || reservedBankIds.has(candidate)) {
          suffix += 1;
          candidate = `${original}-${suffix}`;
        }
        finalId = candidate;
      }
      usedBankIds.add(finalId);
      if (finalId !== original) {
        bank.bankId = finalId;
        for (const q of bank.questions ?? []) {
          q.bankId = finalId;
        }
      }
    }
    const titleCounts = /* @__PURE__ */ new Map();
    for (const bank of list) {
      if (!bank) continue;
      const base = toStr(bank.baseTitle || bank.title).trim();
      titleCounts.set(base, (titleCounts.get(base) ?? 0) + 1);
    }
    const usedTitles = /* @__PURE__ */ new Set();
    for (const bank of list) {
      if (!bank) continue;
      const base = toStr(bank.baseTitle || bank.title).trim();
      if ((titleCounts.get(base) ?? 0) > 1) {
        const fileLabel = baseNameWithoutExt(
          toStr(bank.fileName || bank.bankId).split("/").pop() ?? ""
        );
        let title = `${base} [${fileLabel}]`;
        if (usedTitles.has(title)) {
          title = `${title} (${bank.bankId})`;
        }
        bank.title = title;
      } else {
        bank.title = base;
      }
      usedTitles.add(bank.title);
      for (const q of bank.questions ?? []) {
        q.bankTitle = bank.title;
      }
    }
    return list;
  }
  function warning(code, message, questionId, level = "warning") {
    const item = { code, message, level };
    if (questionId) item.questionId = questionId;
    return item;
  }
  function inspectBankQuality(bank) {
    const warnings = [];
    const questions = bank?.questions ?? [];
    function checkBraces(id, label, text) {
      const { balanced, openCount, closeCount } = validateLatexBraces(text);
      if (!balanced) {
        warnings.push(warning(
          "unbalanced_braces",
          `题目 ${id} ${label} LaTeX 花括号不平衡（左 ${openCount} / 右 ${closeCount}）`,
          id
        ));
      }
    }
    let choiceCount = 0;
    let proofCount = 0;
    const stemCounts = /* @__PURE__ */ new Map();
    for (const q of questions) {
      const norm = normalizeForFingerprint(q.stem ?? "");
      if (!norm) continue;
      stemCounts.set(norm, (stemCounts.get(norm) ?? 0) + 1);
    }
    for (const q of questions) {
      if (q.kind === "choice") choiceCount += 1;
      else proofCount += 1;
      if (!q.tags || !q.tags.length) {
        warnings.push(warning("missing_tags", `题目 ${q.id} 缺少考点标签`, q.id));
      }
      if (!toStr(q.stem).trim()) {
        warnings.push(warning("empty_stem", `题目 ${q.id} 题干为空`, q.id, "error"));
      }
      if (q.kind === "choice") {
        const solution = toStr(q.solution).trim();
        const explanation2 = toStr(q.explanation).trim();
        if (solution || explanation2) {
          for (const word of FORBIDDEN_JUMP_WORDS) {
            const inSolution = solution.includes(word);
            if (inSolution || explanation2.includes(word)) {
              warnings.push(
                warning(
                  "forbidden_jump_word",
                  `题目 ${q.id} ${inSolution ? "标准解答" : "解析"}中出现跳步词「${word}」，缺少推导过程`,
                  q.id
                )
              );
              break;
            }
          }
        } else {
          warnings.push(warning("missing_explanation", `题目 ${q.id} 缺少解析`, q.id));
        }
        checkBraces(q.id, "题干", q.stem ?? "");
        if (solution) checkBraces(q.id, "标准解答", solution);
        if (explanation2) checkBraces(q.id, "解析", explanation2);
        if (!q.correctOptionIds || !q.correctOptionIds.length) {
          warnings.push(
            warning("missing_correct_answer", `题目 ${q.id} 没有正确答案`, q.id, "error")
          );
        }
        const optionIds = new Set((q.options ?? []).map((opt) => opt.id));
        if (optionIds.size !== (q.options ?? []).length) {
          warnings.push(
            warning("invalid_option", `题目 ${q.id} 存在重复选项 ID`, q.id, "error")
          );
        }
        if ((q.options ?? []).length < 2) {
          warnings.push(
            warning("invalid_option", `题目 ${q.id} 选项不足 2 个`, q.id, "error")
          );
        }
        for (const id of q.correctOptionIds ?? []) {
          if (!optionIds.has(id)) {
            warnings.push(
              warning(
                "invalid_option",
                `题目 ${q.id} 正确答案引用了不存在的选项: ${id}`,
                q.id,
                "error"
              )
            );
          }
        }
      } else {
        const proofText = [q.keyIdea, ...q.proofSteps ?? []].join("\n");
        const stemBrace = validateLatexBraces(q.stem ?? "");
        if (!stemBrace.balanced) {
          warnings.push(
            warning(
              "unbalanced_braces",
              `题目 ${q.id} 题干 LaTeX 花括号不平衡（左 ${stemBrace.openCount} / 右 ${stemBrace.closeCount}）`,
              q.id
            )
          );
        }
        const proofBrace = validateLatexBraces(proofText);
        if (proofText.trim() && !proofBrace.balanced) {
          warnings.push(
            warning(
              "unbalanced_braces",
              `题目 ${q.id} 证明过程 LaTeX 花括号不平衡（左 ${proofBrace.openCount} / 右 ${proofBrace.closeCount}）`,
              q.id
            )
          );
        }
      }
      const norm = normalizeForFingerprint(q.stem ?? "");
      if (norm && (stemCounts.get(norm) ?? 0) > 1) {
        warnings.push(
          warning("duplicate_stem", `题目 ${q.id} 与题库内其它题目题干重复`, q.id)
        );
      }
    }
    return {
      bankId: toStr(bank?.bankId),
      title: toStr(bank?.title),
      totalQuestions: questions.length,
      choiceCount,
      proofCount,
      issuesCount: (bank?.issues ?? []).length,
      warnings
    };
  }

  // src/storage/validation.ts
  function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function strings(value) {
    return Array.isArray(value) && value.every((v) => typeof v === "string");
  }
  function count(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }
  function tier(value) {
    return value === "all" || count(value) && value > 0;
  }
  var modes = ["random", "sequential", "exam"];
  var proofModes = ["mixed", "only_proof", "no_proof"];
  var sources = ["catalog", "manifest", "local", "import", "unknown"];
  var outcomes = ["right", "wrong", "dont_know"];
  var defaults = createQuestionRecord();
  function record(value) {
    if (!object(value)) return false;
    for (const [key, raw] of Object.entries(value)) {
      if (key === "fingerprint" && raw !== void 0 && typeof raw !== "string") return false;
      if (key === "wrongReason" && raw !== "" && raw !== "auto" && raw !== "manual") return false;
      if (!Object.hasOwnProperty.call(defaults, key) || key === "fingerprint") continue;
      const initial = defaults[key];
      if (typeof raw !== typeof initial) return false;
      if (typeof raw === "number" && (!Number.isFinite(raw) || raw < 0 || key !== "easeFactor" && !count(raw))) return false;
    }
    return true;
  }
  var choices = {
    theme: ["light", "warm", "dark"],
    fontSize: ["sm", "md", "lg"],
    studyMode: modes,
    proofMode: proofModes
  };
  function preferences(raw, legacy = false) {
    const prefs = { ...DEFAULT_USER_PREFS };
    if (raw === void 0) return prefs;
    if (!object(raw)) throw new PayloadError("CORRUPT", "prefs");
    for (const key of Object.keys(prefs)) {
      if (!(key in raw)) continue;
      const value = raw[key];
      const valid = choices[key] ? typeof value === "string" && choices[key].includes(value) : key === "activeSubject" ? typeof value === "string" : key === "selectedBankIds" ? value === null || strings(value) : key === "selectedScopedCats" || key === "selectedOriginTypes" ? strings(value) : key === "selectedTier" || key === "examTier" ? tier(value) : typeof prefs[key] === "number" ? count(value) && value > 0 : typeof value === "boolean";
      if (valid) Object.assign(prefs, { [key]: value });
      else if (!legacy) throw new PayloadError("CORRUPT", `prefs.${key}`);
    }
    return prefs;
  }
  function session(s) {
    if (!object(s)) return false;
    if (s.version !== void 0 && s.version !== 2) throw new PayloadError("UNSUPPORTED_VERSION", "activeSession");
    const c = s.config;
    if (s.version !== 2 || typeof s.id !== "string" || !s.id || typeof s.title !== "string" || !object(c) || typeof s.mode !== "string" || !modes.includes(s.mode) || c.mode !== s.mode || !strings(c.bankIds) || !strings(c.selectedScopedCats) || !strings(c.originTypes) || !strings(c.tags) || !tier(c.tier) || typeof c.proofMode !== "string" || !proofModes.includes(c.proofMode) || !["smartWeight", "shuffleOptions", "skipMastered", "onlyUnseen"].every((k) => typeof c[k] === "boolean") || typeof s.finished !== "boolean" || !strings(s.flaggedKeys) || !count(s.createdAt) || !count(s.updatedAt) || s.poolKeys !== void 0 && !strings(s.poolKeys) || s.submittedAt !== void 0 && !count(s.submittedAt) || s.examDurationMinutes !== void 0 && (!count(s.examDurationMinutes) || !s.examDurationMinutes) || !Array.isArray(s.items) || !count(s.currentIndex) || s.currentIndex >= Math.max(1, s.items.length)) return false;
    const keys = /* @__PURE__ */ new Set();
    const bankIds = new Set(c.bankIds);
    return s.items.every((it) => {
      if (!object(it) || typeof it.bankId !== "string" || !bankIds.has(it.bankId) || typeof it.questionId !== "string" || it.key !== makeQuestionKey(it.bankId, it.questionId) || keys.has(it.key)) return false;
      keys.add(it.key);
      return (it.fingerprint === void 0 || typeof it.fingerprint === "string") && strings(it.selectedOrigIds) && typeof it.flagged === "boolean" && typeof it.countedInStats === "boolean" && (it.proofFirstPick === null || it.proofFirstPick === "know" || it.proofFirstPick === "dont_know") && typeof it.status === "string" && [...outcomes, "unanswered", "verifying"].includes(it.status) && Array.isArray(it.displayOptions) && it.displayOptions.every((o) => object(o) && typeof o.origId === "string" && typeof o.text === "string" && typeof o.displayKey === "string");
    });
  }
  function dependencies(raw) {
    return Array.isArray(raw) && raw.every((d) => object(d) && typeof d.bankId === "string" && d.bankId && typeof d.source === "string" && sources.includes(d.source) && typeof d.bankVersion === "string");
  }
  function importedBank(value) {
    if (!object(value)) throw new PayloadError("CORRUPT", "extraBanks");
    const raw = value.rawObject ?? value.bank ?? value;
    const id = value.bankId ?? (object(raw) ? raw.bankId : void 0);
    const file = value.fileName;
    if (typeof id !== "string" || !id.trim() || file !== void 0 && typeof file !== "string") {
      throw new PayloadError("CORRUPT", "extraBanks.bankId");
    }
    const b = normalizeAndValidateBank(raw, file || `${id}.json`, "import", id);
    if (typeof value.title === "string" && value.title !== b.title) {
      b.title = value.title;
      for (const q of b.questions) q.bankTitle = b.title;
    }
    return b;
  }
  function validate(key, raw) {
    if (raw === void 0) return;
    if (object(raw) && typeof raw.version === "number" && raw.version > 2) throw new PayloadError("UNSUPPORTED_VERSION", key);
    switch (key) {
      case "stats":
        if (object(raw) && Object.values(raw).every(record)) return;
        break;
      case "prefs":
        preferences(raw);
        return;
      case "sequentialCursors":
        if (object(raw) && Object.values(raw).every(count)) return;
        break;
      case "attemptLog":
        if (Array.isArray(raw) && raw.every((e) => object(e) && count(e.ts) && typeof e.key === "string" && typeof e.bankId === "string" && e.bankId && parseQuestionKey(e.key)?.bankId === e.bankId && typeof e.category === "string" && strings(e.tags) && typeof e.outcome === "string" && outcomes.includes(e.outcome) && (e.attemptId === void 0 || typeof e.attemptId === "string" && e.attemptId))) return;
        break;
      case "activeSession":
        if (raw === null || session(raw)) return;
        break;
      case "extraBanks":
        if (Array.isArray(raw) && raw.every((b) => object(b) && typeof b.bankId === "string" && b.bankId.trim() && Array.isArray(b.questions)) && new Set(raw.map((b) => b.bankId)).size === raw.length) return;
        break;
      case "migration":
        if (object(raw) && raw.v1StatsMigrated === true && raw.v1PrefsMigrated === true && raw.v1ExtraBanksMigrated === true && count(raw.completedAt)) return;
        break;
      case "receipts":
        if (strings(raw)) return;
        break;
      case "lastSavedAt":
      case "lastBackupAt":
        if (count(raw)) return;
        break;
    }
    throw new PayloadError("CORRUPT", key);
  }

  // src/storage/backup.ts
  function namespaceImports(data2, external, localIds = []) {
    const taken = /* @__PURE__ */ new Set([...external.map((d) => d.bankId), ...localIds]);
    const changes = /* @__PURE__ */ new Map();
    for (const bank of data2.extraBanks) {
      const old = bank.bankId;
      const imported = old.startsWith("import:");
      if (imported && !taken.has(old)) {
        taken.add(old);
        continue;
      }
      const base = imported ? old : `import:${old}`;
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
      if (imported || !taken.has(old)) changes.set(old, id);
      taken.add(id);
      bank.bankId = id;
      for (const q of bank.questions) q.bankId = id;
    }
    if (!changes.size) return false;
    const remap = (id) => changes.get(id) ?? id;
    const keyOf2 = (key) => {
      const parsed = parseQuestionKey(key);
      return parsed && changes.has(parsed.bankId) ? makeQuestionKey(remap(parsed.bankId), parsed.questionId) : key;
    };
    for (const [key, record2] of Object.entries(data2.stats)) {
      const next = keyOf2(key);
      if (next === key) continue;
      if (data2.stats[next]) throw new Error(`题库记录冲突：${next}`);
      data2.stats[next] = record2;
      delete data2.stats[key];
    }
    for (const e of data2.attemptLog) {
      e.bankId = remap(e.bankId);
      e.key = keyOf2(e.key);
    }
    const prefs = data2.prefs;
    prefs.selectedBankIds = prefs.selectedBankIds?.map(remap) ?? null;
    prefs.selectedScopedCats = prefs.selectedScopedCats.map(keyOf2);
    for (const [key, value] of Object.entries(data2.sequentialCursors)) {
      let next = keyOf2(key);
      if (key.startsWith("[")) {
        const parts = JSON.parse(key);
        if (Array.isArray(parts) && Array.isArray(parts[2])) {
          parts[0] = remap(parts[0]);
          parts[2] = parts[2].map(keyOf2).sort();
          next = JSON.stringify(parts);
        }
      }
      if (key === next) continue;
      data2.sequentialCursors[next] = Math.max(data2.sequentialCursors[next] ?? 0, value);
      delete data2.sequentialCursors[key];
    }
    const s = data2.activeSession;
    if (s) {
      s.config.bankIds = s.config.bankIds.map(remap);
      s.config.selectedScopedCats = s.config.selectedScopedCats.map(keyOf2);
      s.flaggedKeys = s.flaggedKeys.map(keyOf2);
      s.poolKeys = s.poolKeys?.map(keyOf2);
      for (const it of s.items) {
        it.key = keyOf2(it.key);
        it.bankId = remap(it.bankId);
      }
    }
    return true;
  }
  function bankDependencies(data2, external) {
    const banks = new Map(external.map((d) => [d.bankId, d]));
    for (const { bankId, bankVersion } of data2.extraBanks) banks.set(bankId, { bankId, bankVersion, source: "import" });
    const include = (bankId) => {
      if (bankId && !banks.has(bankId)) banks.set(bankId, { bankId, bankVersion: "", source: "unknown" });
    };
    for (const key of Object.keys(data2.stats)) include(parseQuestionKey(key)?.bankId);
    for (const entry of data2.attemptLog) include(entry.bankId);
    data2.activeSession?.config.bankIds.forEach(include);
    return [...banks.values()];
  }
  function mergeRecord(a, b) {
    const useB = b.lastPracticedAt > a.lastPracticedAt || b.lastPracticedAt === a.lastPracticedAt && b.attempts > a.attempts;
    const merged = useB ? { ...a, ...b } : { ...b, ...a };
    for (const key of ["attempts", "rightCount", "totalWrong", "graduatedCount", "favoritedAt"]) merged[key] = Math.max(a[key] || 0, b[key] || 0);
    merged.isFavorite = Boolean(a.isFavorite || b.isFavorite);
    if (a.lastPracticedAt === b.lastPracticedAt && a.attempts === b.attempts) {
      merged.manualMastered = Boolean(a.manualMastered && !a.inWrongBook || b.manualMastered && !b.inWrongBook);
    }
    const separator = "\n\n---\n\n";
    merged.note = [...new Set([...a.note.split(separator), ...b.note.split(separator)].filter(Boolean))].join(separator);
    return merged;
  }
  function mergeLog(entries) {
    const ids = /* @__PURE__ */ new Set();
    const legacy = /* @__PURE__ */ new Set();
    const tuples = /* @__PURE__ */ new Set();
    for (const e of entries) if (e.attemptId) tuples.add(JSON.stringify([e.ts, e.key, e.outcome]));
    return entries.filter((e) => {
      if (e.attemptId) {
        if (ids.has(e.attemptId)) return false;
        ids.add(e.attemptId);
      } else {
        const key = JSON.stringify([e.ts, e.key, e.outcome]);
        if (tuples.has(key) || legacy.has(key)) return false;
        legacy.add(key);
      }
      return true;
    }).sort((a, b) => a.ts - b.ts).slice(-MAX_ATTEMPT_LOG);
  }
  function mergeContents(local, backup) {
    const stats = local.stats;
    for (const [key, next] of Object.entries(backup.stats)) stats[key] = stats[key] ? mergeRecord(stats[key], next) : next;
    const cursors = local.sequentialCursors;
    for (const [key, value] of Object.entries(backup.sequentialCursors)) cursors[key] = Math.max(value, cursors[key] ?? 0);
    const banks = /* @__PURE__ */ new Map();
    for (const bank of [...backup.extraBanks, ...local.extraBanks]) banks.set(bank.bankId, bank);
    return {
      stats,
      prefs: local.prefs,
      sequentialCursors: cursors,
      activeSession: local.activeSession,
      attemptLog: mergeLog(local.attemptLog.concat(backup.attemptLog)),
      extraBanks: [...banks.values()]
    };
  }

  // src/storage/local-server-backend.ts
  var LOCAL_BOOTSTRAP_NOTICE = "✓ 已将浏览器已有进度自动同步到本地硬盘 data/progress.json";
  var LOCAL_TOKEN_KEY_PREFIX = "pq_local_token:";
  var LOCAL_FILE_MESSAGES = {
    disconnected: "本地硬盘持久化服务已断开，当前修改仅暂存在内存中。请重新启动「开始刷题」或立即导出备份。",
    timeout: "本地硬盘持久化服务响应超时，当前修改仅暂存在内存中。请重新启动「开始刷题」或立即导出备份。",
    conflict: "本地进度文件已在其他页面或程序中更新，当前页面数据已过期。请刷新页面加载最新进度（刷新前可先导出备份）。",
    corrupt: "本地进度文件 data/progress.json 已损坏或版本不受支持，已停止写入以保护原文件，请导出备份或修复后重试。",
    unauthorized: "本地服务授权已失效，请通过「开始刷题」重新打开页面。",
    server: "本地硬盘服务请求失败，请重试或导出备份。"
  };
  var LOCAL_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
  var REQUEST_TIMEOUT_MS = 8e3;
  var LocalServerError = class extends Error {
    constructor(reason, message) {
      super(message);
      this.reason = reason;
      this.name = "LocalServerError";
    }
  };
  function isPlainObject2(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function readSessionStorage(preferred) {
    if (preferred !== void 0) return preferred;
    try {
      return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
    } catch {
      return null;
    }
  }
  function takeUrlLocalToken() {
    const loc = typeof globalThis.location !== "undefined" ? globalThis.location : void 0;
    if (!loc || typeof loc.search !== "string" || !loc.search) return null;
    let raw = "";
    try {
      const params = new URLSearchParams(loc.search);
      if (!params.has("pq_token")) return null;
      raw = params.get("pq_token")?.trim() ?? "";
      params.delete("pq_token");
      const query = params.toString();
      globalThis.history?.replaceState(null, "", `${loc.pathname}${query ? `?${query}` : ""}${loc.hash}`);
    } catch {
      return LOCAL_TOKEN_PATTERN.test(raw) ? raw : null;
    }
    return LOCAL_TOKEN_PATTERN.test(raw) ? raw : null;
  }
  function detectLocalServerSession(env = {}) {
    if (env.localServer === null) return null;
    if (env.localServer) return { ...env.localServer, sessionStorage: readSessionStorage(env.sessionStorage) };
    const loc = typeof globalThis.location !== "undefined" ? globalThis.location : void 0;
    if (!loc || loc.hostname !== "127.0.0.1" || loc.protocol !== "http:") return null;
    const sessionStorage = readSessionStorage(env.sessionStorage);
    const tokenKey = `${LOCAL_TOKEN_KEY_PREFIX}${loc.host}`;
    let stored = null;
    try {
      stored = sessionStorage?.getItem(tokenKey) ?? null;
    } catch {
      stored = null;
    }
    const candidate = env.urlToken === void 0 ? takeUrlLocalToken() : typeof env.urlToken === "string" && LOCAL_TOKEN_PATTERN.test(env.urlToken) ? env.urlToken : null;
    if (candidate) {
      return { baseUrl: loc.origin, token: candidate, tokenKey, sessionStorage, candidateToken: candidate, storedToken: stored };
    }
    if (!stored) return null;
    return { baseUrl: loc.origin, token: stored, tokenKey, sessionStorage };
  }
  async function requestJson(session2, method, pathname, body) {
    const fetchImpl = session2.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetchImpl) throw new LocalServerError("disconnected", LOCAL_FILE_MESSAGES.disconnected);
    const headers = { "X-PQ-Token": session2.token };
    if (body !== void 0) headers["Content-Type"] = "application/json";
    const timeoutMs = typeof session2.requestTimeoutMs === "number" && session2.requestTimeoutMs > 0 ? session2.requestTimeoutMs : REQUEST_TIMEOUT_MS;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer;
    try {
      const timeoutPromise = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          reject(new LocalServerError("disconnected", LOCAL_FILE_MESSAGES.timeout));
        }, timeoutMs);
      });
      const requestPromise = (async () => {
        const response2 = await fetchImpl(`${session2.baseUrl.replace(/\/+$/, "")}${pathname}`, {
          method,
          headers,
          body: body !== void 0 ? JSON.stringify(body) : void 0,
          signal: controller?.signal
        });
        let payload2 = null;
        try {
          payload2 = await response2.json();
        } catch {
          payload2 = null;
        }
        return { response: response2, payload: payload2 };
      })();
      const { response, payload } = await Promise.race([requestPromise, timeoutPromise]);
      return { status: response.status, body: isPlainObject2(payload) ? payload : null };
    } catch (error) {
      if (error instanceof LocalServerError) throw error;
      if (controller?.signal.aborted || isPlainObject2(error) && error.name === "AbortError" || error instanceof Error && error.name === "AbortError") {
        throw new LocalServerError("disconnected", LOCAL_FILE_MESSAGES.timeout);
      }
      throw new LocalServerError("disconnected", LOCAL_FILE_MESSAGES.disconnected);
    } finally {
      clearTimeout(timer);
    }
  }
  function failure(status, body) {
    if (status === 409) return new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict);
    if (status === 422) {
      return body?.status === "unsupported_version" ? new PayloadError("UNSUPPORTED_VERSION", "data/progress.json") : new PayloadError("CORRUPT", "data/progress.json");
    }
    if (status === 401 || status === 403) return new LocalServerError("unauthorized", LOCAL_FILE_MESSAGES.unauthorized);
    if (status === 413) {
      return new LocalServerError("server_error", "本地进度超过 25 MB 上限，无法保存。请导出备份后清理或重置记录。");
    }
    const detail = typeof body?.error === "string" ? body.error : `HTTP ${status}`;
    return new LocalServerError("server_error", `本地硬盘服务请求失败（${detail}），请重试或导出备份。`);
  }
  async function probeLocalServer(session2) {
    try {
      const { status, body } = await requestJson(session2, "GET", "/api/health");
      if (status === 401 || status === 403) {
        return { ok: false, auth: true, error: `本地服务认证失败 (HTTP ${status})` };
      }
      if (status !== 200 || !body || body.ok !== true || body.mode !== "local-file" || typeof body.dataFile !== "string" || typeof body.status !== "string" || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        return { ok: false, auth: false, error: `本地服务健康检查失败 (HTTP ${status})` };
      }
      const health = {
        ok: true,
        mode: "local-file",
        dataFile: body.dataFile,
        revision: body.revision,
        status: body.status === "ok" ? "ok" : body.status === "missing" ? "missing" : "corrupt",
        updatedAt: typeof body.updatedAt === "string" || typeof body.updatedAt === "number" ? body.updatedAt : null,
        ...typeof body.error === "string" ? { error: body.error } : {}
      };
      return { ok: true, health, session: session2 };
    } catch (error) {
      return { ok: false, auth: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  function browserSnapshot(raw) {
    const out = {
      stats: raw.stats ?? {},
      prefs: raw.prefs ?? { ...DEFAULT_USER_PREFS },
      attemptLog: raw.attemptLog ?? [],
      activeSession: raw.activeSession ?? null,
      sequentialCursors: raw.sequentialCursors ?? {},
      extraBanks: raw.extraBanks ?? [],
      receipts: raw.receipts ?? [],
      lastSavedAt: typeof raw.lastSavedAt === "number" ? raw.lastSavedAt : 0,
      lastBackupAt: typeof raw.lastBackupAt === "number" ? raw.lastBackupAt : 0
    };
    if (raw.migration !== void 0 && raw.migration !== null) out.migration = raw.migration;
    return out;
  }
  function hasBrowserProgress(raw) {
    const stats = isPlainObject2(raw.stats) && Object.keys(raw.stats).length > 0;
    const banks = Array.isArray(raw.extraBanks) && raw.extraBanks.length > 0;
    const log = Array.isArray(raw.attemptLog) && raw.attemptLog.length > 0;
    const cursors = isPlainObject2(raw.sequentialCursors) && Object.keys(raw.sequentialCursors).length > 0;
    return stats || banks || log || cursors;
  }
  var LocalServerStorageBackend = class {
    constructor(session2, health) {
      this.session = session2;
      this.revision = 0;
      this.diverged = false;
      this.synced = Boolean(health && Number.isSafeInteger(health.revision) && health.revision >= 0);
      if (this.synced && health) this.revision = health.revision;
    }
    async fetchDisk() {
      const { status, body } = await requestJson(this.session, "GET", "/api/state");
      if (status !== 200 || !body || body.ok !== true) throw failure(status, body);
      if (body.status === "missing") return { status: "missing", revision: 0, updatedAt: null, data: {} };
      if (body.status !== "ok" || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0 || !isPlainObject2(body.data)) {
        throw new PayloadError("CORRUPT", "data/progress.json");
      }
      const updatedAt = typeof body.updatedAt === "string" || typeof body.updatedAt === "number" ? body.updatedAt : null;
      return { status: "ok", revision: body.revision, updatedAt, data: body.data };
    }
    async transaction(keys, write, change) {
      if (write && this.diverged) throw new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict);
      const disk = await this.fetchDisk();
      if (!this.synced) {
        this.synced = true;
        if (disk.status === "ok") this.revision = disk.revision;
      } else {
        if (disk.status === "missing" && this.revision > 0) {
          this.diverged = true;
          throw new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict);
        }
        if (disk.status === "ok" && disk.revision < this.revision) {
          this.diverged = true;
          throw new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict);
        }
      }
      if (write && disk.revision !== this.revision) {
        this.diverged = true;
        throw new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict);
      }
      const raw = disk.status === "ok" ? { ...disk.data } : {};
      const update = change(raw);
      if (!write) {
        if (disk.status === "ok") this.revision = disk.revision;
        return update.result;
      }
      if (!update.set && !update.putBanks) return update.result;
      const next = browserSnapshot(disk.data);
      if (update.set) {
        for (const key of allKeys) {
          const value = update.set[key];
          if (value !== void 0) next[key] = value;
        }
      }
      if (update.putBanks) {
        const banks = new Map((next.extraBanks ?? []).map((bank) => [bank.bankId, bank]));
        for (const bank of update.putBanks) banks.set(bank.bankId, bank);
        next.extraBanks = [...banks.values()];
      }
      const { status, body } = await requestJson(this.session, "PUT", "/api/state", {
        expectedRevision: this.revision,
        data: next
      });
      if (status !== 200 || !body || body.ok !== true) {
        if (status === 409) this.diverged = true;
        throw failure(status, body);
      }
      if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        throw new LocalServerError("server_error", LOCAL_FILE_MESSAGES.server);
      }
      this.revision = body.revision;
      this.synced = true;
      return update.result;
    }
    /** 首次启动且磁盘缺失时，用浏览器既有进度播种 data/progress.json（expectedRevision 0）。 */
    async seed(data2) {
      const { status, body } = await requestJson(this.session, "PUT", "/api/state", { expectedRevision: 0, data: data2 });
      if (status !== 200 || !body || body.ok !== true) throw failure(status, body);
      if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        throw new LocalServerError("server_error", LOCAL_FILE_MESSAGES.server);
      }
      this.revision = body.revision;
      this.synced = true;
      this.diverged = false;
    }
    /** 断线/降级后重试：只有磁盘 revision 与本页已知 revision 一致时才能安全续写。 */
    async checkRecovery() {
      if (this.diverged) return { ok: false, reason: "conflict" };
      const known = this.revision;
      let disk;
      try {
        disk = await this.fetchDisk();
      } catch (error) {
        if (error instanceof PayloadError) return { ok: false, reason: "corrupt", error };
        if (error instanceof LocalServerError) {
          if (error.reason === "revision_conflict") {
            this.diverged = true;
            return { ok: false, reason: "conflict", error };
          }
          if (error.reason === "unauthorized") return { ok: false, reason: "unauthorized", error };
          return { ok: false, reason: "disconnected", error };
        }
        return { ok: false, reason: "disconnected", error: new LocalServerError("disconnected", LOCAL_FILE_MESSAGES.disconnected) };
      }
      if (!this.synced) {
        if (disk.revision > 0) {
          this.diverged = true;
          return { ok: false, reason: "conflict", error: new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict) };
        }
        this.synced = true;
        this.revision = 0;
        return { ok: true, revision: 0 };
      }
      if (disk.revision !== known) {
        this.diverged = true;
        return { ok: false, reason: "conflict", error: new LocalServerError("revision_conflict", LOCAL_FILE_MESSAGES.conflict) };
      }
      this.revision = disk.revision;
      return { ok: true, revision: disk.revision };
    }
    async dump() {
      const dataFile = this.session.dataFile ?? "data/progress.json";
      try {
        const disk = await this.fetchDisk();
        return {
          backend: "local-file",
          dataFile,
          status: disk.status,
          revision: disk.revision,
          updatedAt: disk.updatedAt,
          data: disk.status === "ok" ? disk.data : null
        };
      } catch (error) {
        if (error instanceof PayloadError) {
          return {
            backend: "local-file",
            dataFile,
            status: error.reason === "UNSUPPORTED_VERSION" ? "unsupported_version" : "corrupt",
            error: String(error)
          };
        }
        throw error;
      }
    }
  };

  // src/storage/storage-adapter.ts
  var StorageWriteError = class extends Error {
    constructor(reason, message, plainMessage = false) {
      super(message);
      this.reason = reason;
      this.plainMessage = plainMessage;
      this.name = "StorageWriteError";
    }
  };
  function writeError(error) {
    if (error instanceof StorageWriteError) return error;
    if (error instanceof LocalServerError) {
      const reason2 = error.reason === "revision_conflict" ? "version_conflict" : error.reason === "unauthorized" ? "permission_denied" : "backend_unavailable";
      return new StorageWriteError(reason2, error.message, true);
    }
    const name = object(error) ? error.name : "";
    const reason = name === "QuotaExceededError" ? "quota_exceeded" : name === "SecurityError" || name === "NotAllowedError" ? "permission_denied" : name === "AbortError" ? "transaction_aborted" : name === "VersionError" ? "version_conflict" : error instanceof PayloadError || name === "DataCloneError" ? "invalid_data" : "backend_unavailable";
    return new StorageWriteError(reason, `保存失败 (${reason})：${error}`);
  }
  function failureText(error) {
    if (error instanceof LocalServerError) return error.message;
    if (error instanceof StorageWriteError && error.plainMessage) return error.message;
    return String(error);
  }
  function isSafeKey(key) {
    return typeof key === "string" && key !== "__proto__" && key !== "constructor" && key !== "prototype";
  }
  function migrateV1StatsRecord(raw) {
    if (!object(raw)) return createQuestionRecord();
    const result = createQuestionRecord({
      ...raw,
      inWrongBook: raw.inWrongBook === true,
      isFavorite: raw.isFavorite === true,
      manualMastered: raw.manualMastered === true,
      wrongReason: raw.wrongReason === "manual" ? "manual" : raw.wrongReason === "auto" || raw.inWrongBook ? "auto" : "",
      note: String(raw.note ?? ""),
      fingerprint: typeof raw.fingerprint === "string" ? raw.fingerprint : void 0
    });
    for (const key of [
      "attempts",
      "rightCount",
      "wrongStreak",
      "rightStreak",
      "wbRightStreak",
      "totalWrong",
      "graduatedCount",
      "addedAt",
      "lastPracticedAt",
      "nextReviewAt",
      "intervalDays",
      "easeFactor",
      "favoritedAt"
    ]) {
      if (raw[key] === void 0) continue;
      const n = Number(raw[key]);
      result[key] = Number.isFinite(n) && n >= 0 && (key !== "easeFactor" || n > 0) ? n : createQuestionRecord()[key];
    }
    return result;
  }
  function statsMap(raw) {
    const stats = /* @__PURE__ */ Object.create(null);
    if (object(raw)) for (const [key, value] of Object.entries(raw)) {
      if (isSafeKey(key)) stats[key] = migrateV1StatsRecord(value);
    }
    return stats;
  }
  function contents(raw) {
    const cursors = /* @__PURE__ */ Object.create(null);
    if (object(raw.sequentialCursors)) for (const [key, value] of Object.entries(raw.sequentialCursors)) {
      if (isSafeKey(key)) cursors[key] = value;
    }
    return {
      stats: statsMap(raw.stats),
      prefs: preferences(raw.prefs),
      sequentialCursors: cursors,
      activeSession: raw.activeSession ?? null,
      attemptLog: raw.attemptLog ?? [],
      extraBanks: raw.extraBanks ?? []
    };
  }
  function completed() {
    return { v1StatsMigrated: true, v1PrefsMigrated: true, v1ExtraBanksMigrated: true, completedAt: Date.now() };
  }
  function parseBackup(raw) {
    if (!object(raw) || !object(raw.stats)) return null;
    if (typeof raw.version === "number" && raw.version > 2) throw new Error(`不支持的备份版本 v${raw.version}`);
    const v1 = raw.backupFormat === "portable-quiz-backup-v1";
    if (v1 ? raw.version !== void 0 && raw.version !== 1 : raw.backupFormat !== "portable-quiz-backup-v2" || raw.version !== 2) return null;
    if (!v1 && (!object(raw.prefs) || !Array.isArray(raw.attemptLog) || !object(raw.sequentialCursors))) return null;
    if (raw.exportedAt !== void 0 && (typeof raw.exportedAt !== "string" || !Number.isFinite(Date.parse(raw.exportedAt)))) return null;
    if (raw.bankDependencies !== void 0 && !dependencies(raw.bankDependencies)) return null;
    if (Object.keys(raw.stats).some((key) => isSafeKey(key) && !parseQuestionKey(key))) return null;
    for (const key of fields) validate(key, raw[key]);
    const data2 = contents(raw);
    data2.extraBanks = data2.extraBanks.map(importedBank);
    data2.attemptLog = mergeLog(data2.attemptLog);
    data2.activeSession = null;
    return { data: data2, required: raw.bankDependencies ?? bankDependencies(data2, []) };
  }
  var StorageAdapter = class {
    constructor(env = {}) {
      this.env = env;
      this.ls = null;
      this.factory = null;
      this.localServer = null;
      this.bootstrapped = false;
      this.bootstrapNotice = null;
      this.bootstrapWarning = null;
      this.dirty = false;
      this.queue = Promise.resolve();
      this.subscribers = /* @__PURE__ */ new Set();
      this.external = [];
      this.closed = false;
      const protocol = globalThis.location?.protocol.slice(0, -1);
      this.state = {
        backend: env.indexedDB ? "indexeddb" : env.localStorage ? "localstorage" : "memory",
        protocol: protocol === "http" || protocol === "https" || protocol === "file" ? protocol : "other",
        status: "degraded",
        lastSavedAt: 0,
        lastError: null,
        persisted: null,
        lastBackupAt: 0
      };
    }
    get mode() {
      return this.state.backend;
    }
    get health() {
      return this.state;
    }
    /** 本地硬盘模式是否刚完成首次浏览器进度播种 */
    get bootstrappedFromBrowser() {
      return this.bootstrapped;
    }
    /** 本地硬盘数据文件路径（仅 local-file 模式有值） */
    get localDataFile() {
      return this.localServer?.session.dataFile ?? null;
    }
    /** 消费一次性提示（由 AppState.init 负责 toast） */
    takeBootstrapNotice() {
      const notice = this.bootstrapNotice;
      this.bootstrapNotice = null;
      return notice;
    }
    takeBootstrapWarning() {
      const warning3 = this.bootstrapWarning;
      this.bootstrapWarning = null;
      return warning3;
    }
    /** 降级期间是否有未能落盘的内存修改（决定重试后是否需要整份快照同步） */
    get hasUnsyncedWrites() {
      return this.dirty;
    }
    onHealthChange(listener) {
      this.subscribers.add(listener);
      listener(this.state);
      return () => this.subscribers.delete(listener);
    }
    update(patch) {
      this.state = { ...this.state, ...patch };
      for (const subscriber of this.subscribers) subscriber(this.state);
    }
    report(error) {
      const corrupt = error instanceof PayloadError || this.state.status === "corrupt";
      const localErrorReason = error instanceof LocalServerError ? error.reason : error instanceof PayloadError ? "corrupt" : void 0;
      this.update({
        status: corrupt ? "corrupt" : "degraded",
        lastError: failureText(error),
        ...localErrorReason ? { localErrorReason } : {}
      });
    }
    setBankDependencies(banks) {
      this.external = banks;
    }
    ready() {
      return this.opening ?? (this.opening = this.open().catch((error) => {
        this.report(error);
        throw error;
      }));
    }
    async open() {
      let issue;
      let hasSnapshot = false;
      try {
        this.ls = this.env.localStorage === void 0 ? globalThis.localStorage ?? null : this.env.localStorage;
        hasSnapshot = this.ls?.getItem(STORAGE_KEYS.snapshot) != null;
      } catch (e) {
        this.ls = null;
        issue = e;
      }
      try {
        this.factory = this.env.indexedDB === void 0 ? globalThis.indexedDB ?? null : this.env.indexedDB;
      } catch (e) {
        issue = e;
      }
      const detected = detectLocalServerSession({
        localServer: this.env.localServer,
        sessionStorage: this.env.sessionStorage,
        urlToken: this.env.urlToken
      });
      if (detected) {
        const probe = await probeLocalServer(detected);
        let activeSession = detected;
        let activeProbe = probe;
        if (!probe.ok && detected.candidateToken && detected.storedToken && detected.storedToken !== detected.candidateToken) {
          const storedSession = {
            ...detected,
            token: detected.storedToken,
            candidateToken: void 0,
            storedToken: void 0
          };
          activeSession = storedSession;
          activeProbe = await probeLocalServer(storedSession);
        }
        if (activeProbe.ok) {
          if (detected.candidateToken && activeSession.token === detected.candidateToken && detected.tokenKey) {
            try {
              detected.sessionStorage?.setItem(detected.tokenKey, detected.candidateToken);
            } catch {
            }
          }
          const session3 = {
            ...activeSession,
            candidateToken: void 0,
            storedToken: void 0,
            dataFile: activeSession.dataFile ?? activeProbe.health.dataFile
          };
          const backend2 = new LocalServerStorageBackend(session3, activeProbe.health);
          if (activeProbe.health.status === "missing") {
            const seeded = await this.seedFromBrowser(backend2);
            if (seeded.seeded) {
              this.bootstrapped = true;
              this.bootstrapNotice = LOCAL_BOOTSTRAP_NOTICE;
            } else if (seeded.error) {
              this.bootstrapWarning = `无法将浏览器已有进度同步到本地硬盘：${seeded.error}`;
            }
          }
          this.backend = backend2;
          this.localServer = backend2;
          this.state.backend = "local-file";
          const metadata3 = await this.backend.transaction(allKeys, false, (raw) => {
            for (const key of allKeys) validate(key, raw[key]);
            return { result: { lastSavedAt: Number(raw.lastSavedAt ?? 0), lastBackupAt: Number(raw.lastBackupAt ?? 0) } };
          });
          this.update({ ...metadata3, persisted: null, status: "persistent", lastError: null, localErrorReason: null });
          return;
        }
        const reason = activeProbe.auth ? "unauthorized" : "disconnected";
        const message = activeProbe.auth ? LOCAL_FILE_MESSAGES.unauthorized : activeProbe.error === LOCAL_FILE_MESSAGES.timeout ? LOCAL_FILE_MESSAGES.timeout : LOCAL_FILE_MESSAGES.disconnected;
        const session2 = { ...activeSession, candidateToken: void 0, storedToken: void 0 };
        const backend = new LocalServerStorageBackend(session2);
        this.backend = backend;
        this.localServer = backend;
        this.state.backend = "local-file";
        this.update({ status: "degraded", lastError: message, localErrorReason: reason, persisted: null });
        return;
      }
      let db = null;
      if (this.factory && !hasSnapshot) {
        try {
          db = await openDatabase(this.factory);
        } catch (error) {
          if (object(error) && error.name === "VersionError") throw error;
          issue = error;
        }
      }
      if (db) {
        this.backend = indexedBackend(db);
        this.state.backend = "indexeddb";
        const present = await this.backend.transaction(allKeys, false, (raw) => ({ result: allKeys.some((k) => k === "extraBanks" ? raw.extraBanks.length > 0 : raw[k] !== void 0) }));
        if (!present && this.ls && fields.some((key) => this.ls.getItem(STORAGE_KEYS[key]) !== null)) {
          db.close();
          db = null;
        }
      }
      if (db) {
        const disconnected = () => {
          this.closed = true;
          this.report(new Error("IndexedDB 连接已关闭或版本已变化。请导出备份后刷新。"));
        };
        db.onversionchange = () => {
          db.close();
          disconnected();
        };
        db.onclose = disconnected;
      } else {
        this.backend = localBackend(this.ls);
        this.state.backend = this.ls ? "localstorage" : "memory";
        if (this.ls) {
          const probe = `pq-probe-${Math.random()}`;
          try {
            this.ls.setItem(probe, "1");
            this.ls.removeItem(probe);
          } catch (error) {
            issue = writeError(error);
          }
        }
      }
      const metadata2 = await this.backend.transaction(allKeys, false, (raw) => {
        for (const key of allKeys) validate(key, raw[key]);
        return { result: { lastSavedAt: Number(raw.lastSavedAt ?? 0), lastBackupAt: Number(raw.lastBackupAt ?? 0) } };
      });
      let persisted = null;
      if (typeof globalThis.navigator?.storage?.persisted === "function") {
        try {
          persisted = await navigator.storage.persisted();
        } catch {
          persisted = null;
        }
      }
      this.update({
        ...metadata2,
        persisted,
        status: issue || this.mode === "memory" ? "degraded" : "persistent",
        lastError: issue ? String(issue) : this.mode === "memory" ? "仅内存，关闭页面后记录会丢失。" : null
      });
    }
    /**
     * 首次本地硬盘模式且 data/progress.json 缺失时，把浏览器存储里已有的 v2 进度播种到磁盘一次。
     * 读取失败或数据损坏不会阻止页面打开；磁盘已有 revision>0 时绝不用浏览器数据覆盖。
     */
    async seedFromBrowser(backend) {
      let db = null;
      try {
        let source = null;
        if (this.ls && this.ls.getItem(STORAGE_KEYS.snapshot) !== null) {
          source = localBackend(this.ls);
        } else if (this.factory) {
          try {
            db = await openDatabase(this.factory);
          } catch {
            db = null;
          }
          if (db) {
            const candidate = indexedBackend(db);
            const present = await candidate.transaction(allKeys, false, (raw2) => ({ result: allKeys.some((key) => key === "extraBanks" ? (raw2.extraBanks?.length ?? 0) > 0 : raw2[key] !== void 0) }));
            if (present) source = candidate;
          }
          if (!source && this.ls && fields.some((key) => this.ls.getItem(STORAGE_KEYS[key]) !== null)) {
            source = localBackend(this.ls);
          }
        } else if (this.ls) {
          source = localBackend(this.ls);
        }
        if (!source) return { seeded: false };
        const raw = await source.transaction(allKeys, false, (current) => {
          for (const key of allKeys) validate(key, current[key]);
          return { result: { ...current } };
        });
        if (!hasBrowserProgress(raw)) return { seeded: false };
        await backend.seed(browserSnapshot(raw));
        return { seeded: true };
      } catch (error) {
        return { seeded: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        try {
          db?.close();
        } catch {
        }
      }
    }
    run(keys, write, change) {
      const operation = this.queue.then(async () => {
        try {
          await this.ready();
          if (this.closed) throw new Error("存储连接已关闭，请刷新页面。");
          if (write && this.state.status === "corrupt") throw new PayloadError("CORRUPT", "只读");
          let savedAt = 0;
          const value = await this.backend.transaction(keys, write, (raw) => {
            for (const key of keys) validate(key, raw[key]);
            const changes = change(raw);
            if (changes.set || changes.putBanks) {
              const set = changes.set ?? (changes.set = {});
              if (!set.lastBackupAt && this.mode !== "memory") set.lastSavedAt = savedAt = Date.now();
            }
            return changes;
          });
          if (savedAt && !this.closed) {
            this.update({ lastSavedAt: savedAt, status: "persistent", lastError: null, localErrorReason: null });
          }
          return value;
        } catch (error) {
          const corrupt = error instanceof PayloadError || this.state.status === "corrupt";
          const failure2 = write ? writeError(error) : error;
          if (write) this.dirty = true;
          const localErrorReason = error instanceof LocalServerError ? error.reason : error instanceof PayloadError ? "corrupt" : void 0;
          this.update({
            status: corrupt ? "corrupt" : "degraded",
            lastError: failureText(failure2),
            ...localErrorReason ? { localErrorReason } : {}
          });
          throw failure2;
        }
      });
      this.queue = operation.then(() => void 0, () => void 0);
      return operation;
    }
    /** 本地硬盘模式降级后的「重试连接」：仅当磁盘 revision 未变化时才允许继续写入。 */
    retryLocalServer() {
      const operation = this.queue.then(async () => {
        const backend = this.localServer;
        if (!backend) return { ok: false, reason: "not-local-file", health: this.health };
        const result = await backend.checkRecovery();
        if (result.ok) {
          this.update({ status: "persistent", lastError: null, localErrorReason: null });
          return { ok: true, health: this.health };
        }
        if (result.reason === "corrupt") {
          this.update({
            status: "corrupt",
            lastError: String(result.error ?? LOCAL_FILE_MESSAGES.corrupt),
            localErrorReason: "corrupt"
          });
          return { ok: false, reason: "corrupt", health: this.health };
        }
        const message = result.reason === "conflict" ? LOCAL_FILE_MESSAGES.conflict : result.reason === "unauthorized" ? LOCAL_FILE_MESSAGES.unauthorized : LOCAL_FILE_MESSAGES.disconnected;
        const localErrorReason = result.reason === "conflict" ? "revision_conflict" : result.reason === "unauthorized" ? "unauthorized" : "disconnected";
        this.update({ status: "degraded", lastError: message, localErrorReason });
        return { ok: false, reason: result.reason, health: this.health };
      });
      this.queue = operation.then(() => void 0, () => void 0);
      return operation;
    }
    /** 重试连接成功后，把当前内存中的完整进度写回本地硬盘（断线期间未能落盘的修改）。 */
    syncSnapshot(contents2) {
      for (const key of ["stats", "prefs", "attemptLog", "activeSession", "sequentialCursors", "extraBanks"]) {
        validate(key, contents2[key]);
      }
      return this.run([...fields, "receipts"], true, (raw) => {
        const receipts = new Set(Array.isArray(raw.receipts) ? raw.receipts : []);
        for (const entry of contents2.attemptLog) if (entry.attemptId) receipts.add(entry.attemptId);
        const set = { ...contents2, receipts: [...receipts] };
        validate("receipts", set.receipts);
        return { result: void 0, set };
      }).then((value) => {
        this.dirty = false;
        return value;
      });
    }
    async exportRaw() {
      if (!this.backend) throw new Error("存档不可读取");
      return {
        backend: this.mode,
        data: await this.backend.dump(),
        v1Stats: this.ls?.getItem(STORAGE_KEYS.v1Stats),
        v1Prefs: this.ls?.getItem(STORAGE_KEYS.v1Prefs)
      };
    }
    loadData() {
      return this.run(fields, false, (raw) => ({ result: contents(raw) }));
    }
    read(key) {
      return this.run([key], false, (raw) => ({ result: contents({ [key]: raw[key] })[key] }));
    }
    save(set) {
      return this.run(Object.keys(set), true, () => {
        for (const key of Object.keys(set)) validate(key, set[key]);
        return { result: void 0, set };
      });
    }
    loadStats() {
      return this.read("stats");
    }
    saveStats(stats) {
      return this.save({ stats: statsMap(stats) });
    }
    loadPrefs() {
      return this.read("prefs");
    }
    savePrefs(prefs) {
      return this.save({ prefs: { ...prefs } });
    }
    loadAttemptLog() {
      return this.read("attemptLog");
    }
    saveAttemptLog(log) {
      return this.save({ attemptLog: log.slice(-MAX_ATTEMPT_LOG) });
    }
    appendAttemptLog(entry) {
      return this.run(["attemptLog"], true, (raw) => {
        validate("attemptLog", [entry]);
        const log = raw.attemptLog ?? [];
        if (entry.attemptId && log.some((e) => e.attemptId === entry.attemptId)) return { result: log };
        log.push(entry);
        if (log.length > MAX_ATTEMPT_LOG) log.splice(0, log.length - MAX_ATTEMPT_LOG);
        return { result: log, set: { attemptLog: log } };
      });
    }
    loadActiveSession() {
      return this.read("activeSession");
    }
    saveActiveSession(session2) {
      return this.save({ activeSession: session2 });
    }
    loadSequentialCursors() {
      return this.read("sequentialCursors");
    }
    saveSequentialCursors(cursors) {
      return this.save({ sequentialCursors: { ...cursors } });
    }
    loadExtraBanks() {
      return this.read("extraBanks");
    }
    saveExtraBank(bank) {
      return this.saveExtraBanks([bank]);
    }
    saveExtraBanks(banks, prefs) {
      return this.run([], true, () => {
        validate("extraBanks", banks);
        if (prefs) validate("prefs", prefs);
        return { result: void 0, putBanks: banks, set: prefs ? { prefs } : void 0 };
      });
    }
    clearExtraBanks() {
      return this.save({ extraBanks: [] });
    }
    resetProgress() {
      return this.save({ stats: {}, attemptLog: [], receipts: [], sequentialCursors: {}, activeSession: null, migration: completed() });
    }
    commitAnswer({ attempt, activeSession, sequentialCursors }) {
      return this.settle([attempt], activeSession, sequentialCursors);
    }
    commitExamSettlement({ attempts, activeSession = null }) {
      return this.settle(attempts, activeSession, {});
    }
    settle(attempts, activeSession, cursors) {
      return this.run(["stats", "attemptLog", "sequentialCursors", "activeSession", "receipts"], true, (raw) => {
        validate("attemptLog", attempts);
        validate("activeSession", activeSession);
        validate("sequentialCursors", cursors);
        const { stats, attemptLog, sequentialCursors } = contents(raw);
        const receipts = new Set(raw.receipts ?? []);
        for (const e of attemptLog) if (e.attemptId) receipts.add(e.attemptId);
        let applied = 0;
        for (const { attemptId, fingerprint, ...e } of attempts) {
          if (!attemptId) throw new StorageWriteError("invalid_data", "缺少作答编号");
          if (receipts.has(attemptId)) continue;
          receipts.add(attemptId);
          const { record: record2 } = applyAttempt(stats[e.key] ?? createQuestionRecord(), e.outcome, e.ts);
          if (fingerprint) record2.fingerprint = fingerprint;
          stats[e.key] = record2;
          attemptLog.push(e);
          applied++;
        }
        for (const [key, value] of Object.entries(cursors)) sequentialCursors[key] = Math.max(value, sequentialCursors[key] ?? 0);
        if (attemptLog.length > MAX_ATTEMPT_LOG) attemptLog.splice(0, attemptLog.length - MAX_ATTEMPT_LOG);
        const retained = [...receipts].slice(-Math.max(1e4, MAX_ATTEMPT_LOG * 2));
        return { result: applied, set: { stats, attemptLog, activeSession, sequentialCursors, receipts: retained } };
      });
    }
    async exportBackup(live) {
      const data2 = live ?? await this.loadData();
      const now = Date.now();
      this.update({ lastBackupAt: now });
      return {
        backupFormat: "portable-quiz-backup-v2",
        version: 2,
        exportedAt: new Date(now).toISOString(),
        ...data2,
        bankDependencies: bankDependencies(data2, this.external)
      };
    }
    recordBackup() {
      return this.save({ lastBackupAt: this.health.lastBackupAt });
    }
    async importBackup(raw, { mode = "replace" } = {}) {
      let parsed;
      try {
        parsed = parseBackup(raw);
      } catch (error) {
        return { ...contents({}), ok: false, error: `备份校验失败：${error}`, restoredStats: 0, restoredAttempts: 0, missingBankDependencies: [] };
      }
      if (!parsed || mode !== "replace" && mode !== "merge") {
        return { ...contents({}), ok: false, error: "不是有效的学习备份文件", restoredStats: 0, restoredAttempts: 0, missingBankDependencies: [] };
      }
      const { data: data2, required } = parsed;
      return this.run([...fields, "receipts"], true, (current) => {
        const local = contents(current);
        const reserved = new Set(this.external.map((d) => d.bankId));
        if (mode === "merge") for (const bank of local.extraBanks) reserved.add(bank.bankId);
        const conflict = data2.extraBanks.find((bank) => !bank.bankId.startsWith("import:") && reserved.has(bank.bankId));
        if (conflict) throw new StorageWriteError("version_conflict", `备份题库 ${conflict.bankId} 与现有题库 ID 冲突，请先重命名或导出新版备份。`);
        if (mode === "replace") {
          namespaceImports(data2, this.external);
        } else {
          namespaceImports(data2, this.external, local.extraBanks.map((b) => b.bankId));
        }
        const next = mode === "merge" ? mergeContents(local, data2) : data2;
        const available = new Map([...this.external, ...next.extraBanks].map((b) => [b.bankId, b.bankVersion]));
        const missingBankDependencies = required.filter((d) => !available.has(d.bankId) || d.bankVersion && available.get(d.bankId) !== d.bankVersion);
        const receipts = new Set(mode === "merge" ? current.receipts : void 0);
        for (const e of next.attemptLog) if (e.attemptId) receipts.add(e.attemptId);
        return { set: { ...next, migration: completed(), receipts: [...receipts] }, result: {
          ...next,
          ok: true,
          restoredStats: Object.keys(data2.stats).length,
          restoredAttempts: data2.attemptLog.length,
          missingBankDependencies
        } };
      });
    }
    async migrateV1ToV2() {
      const done = await this.run(["migration"], false, (raw) => ({ result: !!raw.migration }));
      if (done) return false;
      let oldStats, oldPrefs, oldBanks;
      try {
        oldStats = parseStored(STORAGE_KEYS.v1Stats, this.ls?.getItem(STORAGE_KEYS.v1Stats));
        oldPrefs = parseStored(STORAGE_KEYS.v1Prefs, this.ls?.getItem(STORAGE_KEYS.v1Prefs));
        validate("stats", oldStats);
        if (oldPrefs !== void 0 && !object(oldPrefs)) throw new PayloadError("CORRUPT", STORAGE_KEYS.v1Prefs);
        oldBanks = this.factory && (this.mode === "indexeddb" || this.mode === "local-file") ? (await legacyBanks(this.factory)).map(importedBank) : [];
      } catch (error) {
        this.report(error);
        throw error;
      }
      return this.run([...fields, "migration"], true, (raw) => {
        if (raw.migration) return { result: false };
        const data2 = contents(raw);
        const stats = raw.stats === void 0 && oldStats !== void 0;
        const prefs = raw.prefs === void 0 && oldPrefs !== void 0;
        if (stats) data2.stats = statsMap(oldStats);
        if (prefs) data2.prefs = preferences(oldPrefs, true);
        const banks = new Map(data2.extraBanks.map((b) => [b.bankId, b]));
        const size = banks.size;
        for (const bank of oldBanks) if (!banks.has(bank.bankId)) banks.set(bank.bankId, bank);
        data2.extraBanks = [...banks.values()];
        const rename = namespaceImports(data2, this.external);
        const changed = stats || prefs || banks.size !== size || rename;
        return { result: changed, set: { ...changed ? data2 : {}, migration: completed() } };
      });
    }
  };
  function createStorageAdapter(env) {
    return new StorageAdapter(env);
  }

  // src/domain/judge.ts
  function judgeChoiceQuestion(q, selectedIds) {
    const originalIdByUpper = /* @__PURE__ */ new Map();
    for (const opt of q.options) {
      const upper = String(opt.id).toUpperCase();
      if (!originalIdByUpper.has(upper)) originalIdByUpper.set(upper, opt.id);
    }
    const correctUpper = /* @__PURE__ */ new Set();
    for (const id of q.correctOptionIds) {
      const upper = String(id).toUpperCase();
      if (!originalIdByUpper.has(upper)) continue;
      correctUpper.add(upper);
    }
    const selectedUpper = /* @__PURE__ */ new Set();
    const selectedOriginal = [];
    for (const raw of selectedIds) {
      const upper = String(raw).toUpperCase();
      const original = originalIdByUpper.get(upper);
      if (original === void 0) continue;
      if (selectedUpper.has(upper)) continue;
      selectedUpper.add(upper);
      selectedOriginal.push(original);
    }
    const missing = [];
    for (const [upper, original] of originalIdByUpper) {
      if (correctUpper.has(upper) && !selectedUpper.has(upper)) missing.push(original);
    }
    const extra = [];
    for (const upper of selectedUpper) {
      if (!correctUpper.has(upper)) {
        const original = originalIdByUpper.get(upper);
        if (original !== void 0) extra.push(original);
      }
    }
    const correct = missing.length === 0 && extra.length === 0;
    if (selectedUpper.size === 0) {
      return { correct: false, outcome: "dont_know", missing, extra };
    }
    return { correct, outcome: correct ? "right" : "wrong", missing, extra };
  }
  function judgeProofQuestion(q, selfCorrect) {
    void q;
    if (selfCorrect) {
      return { correct: true, outcome: "right", missing: [], extra: [] };
    }
    return { correct: false, outcome: "wrong", missing: [], extra: [] };
  }
  function classifyItem(item) {
    if (item.question.kind === "proof") {
      if (item.status === "unanswered" || item.status === "verifying") return "skipped";
      return item.status === "right" ? "correct" : "wrong";
    }
    const judged = judgeChoiceQuestion(item.question, item.selectedOrigIds);
    if (judged.outcome === "dont_know") return "skipped";
    return judged.correct ? "correct" : "wrong";
  }
  function sortBuckets(buckets) {
    return buckets.sort((a, b) => {
      if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
      if (a.total !== b.total) return b.total - a.total;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }
  function toBuckets(acc) {
    const buckets = [];
    for (const [name, stat] of acc) {
      const graded = stat.correct + stat.wrong;
      buckets.push({
        name,
        total: stat.total,
        correct: stat.correct,
        wrong: stat.wrong,
        accuracy: graded > 0 ? stat.correct / graded : 0
      });
    }
    return sortBuckets(buckets);
  }
  function buildCategoryBreakdown(items) {
    const acc = /* @__PURE__ */ new Map();
    for (const item of items) {
      const name = item.question.category;
      const stat = acc.get(name) ?? { total: 0, correct: 0, wrong: 0 };
      stat.total += 1;
      const outcome = classifyItem(item);
      if (outcome === "correct") stat.correct += 1;
      else if (outcome === "wrong") stat.wrong += 1;
      acc.set(name, stat);
    }
    return toBuckets(acc);
  }
  function buildTagBreakdown(items) {
    const acc = /* @__PURE__ */ new Map();
    for (const item of items) {
      const outcome = classifyItem(item);
      for (const tag of item.question.tags ?? []) {
        const stat = acc.get(tag) ?? { total: 0, correct: 0, wrong: 0 };
        stat.total += 1;
        if (outcome === "correct") stat.correct += 1;
        else if (outcome === "wrong") stat.wrong += 1;
        acc.set(tag, stat);
      }
    }
    return toBuckets(acc);
  }
  function gradeExamPaper(items, durationSeconds) {
    const total = items.length;
    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    for (const item of items) {
      const outcome = classifyItem(item);
      if (outcome === "correct") correct += 1;
      else if (outcome === "wrong") wrong += 1;
      else skipped += 1;
    }
    const accuracy = total > 0 ? correct / total : 0;
    const score = total > 0 ? Math.round(correct / total * 100) : 0;
    const duration = Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : 0;
    return {
      total,
      correct,
      wrong,
      skipped,
      accuracy,
      score,
      durationSeconds: duration,
      byCategory: buildCategoryBreakdown(items),
      byTag: buildTagBreakdown(items)
    };
  }

  // src/domain/sampler.ts
  var WEIGHT_UNSEEN = 4.5;
  var WEIGHT_PRIORITY = 6;
  var WEIGHT_SHAKY = 4;
  var WEIGHT_MASTERED = 1;
  var ORDER_DEPENDENT_TEXT = /以上|上述|均不|全选/;
  function computeQuestionWeight(rec, nowMs) {
    if (!rec) return WEIGHT_UNSEEN;
    if (rec.inWrongBook) return WEIGHT_PRIORITY;
    if (rec.manualMastered) return WEIGHT_MASTERED;
    if (isDueForReview(rec, nowMs)) return WEIGHT_PRIORITY;
    if (rec.attempts === 0) return WEIGHT_UNSEEN;
    if (rec.wrongStreak >= 1) return WEIGHT_SHAKY;
    return WEIGHT_MASTERED;
  }
  function randIndex(rng, n) {
    const raw = rng();
    if (!Number.isFinite(raw)) return 0;
    const clamped = Math.min(Math.max(raw, 0), 0.999999999);
    return Math.floor(clamped * n);
  }
  function shuffleInPlace(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = randIndex(rng, i + 1);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }
  function sampleUniform(items, count2, rng) {
    if (count2 <= 0 || items.length === 0) return [];
    const copy = items.slice();
    shuffleInPlace(copy, rng);
    return copy.slice(0, Math.min(count2, copy.length));
  }
  function sampleWeighted(items, weightOf, count2, rng = Math.random) {
    if (count2 <= 0 || items.length === 0) return [];
    const scored = [];
    for (const item of items) {
      const w = weightOf(item);
      if (!Number.isFinite(w) || w <= 0) continue;
      const raw = rng();
      const u = !Number.isFinite(raw) ? 0.5 : raw <= 0 ? 1e-9 : Math.min(raw, 1);
      const score = Math.pow(u, 1 / w);
      scored.push({ item, score });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.min(count2, scored.length)).map((s) => s.item);
  }
  function sampleRandomQuestions(questions, stats, count2, opts = {}) {
    if (count2 <= 0 || questions.length === 0) return [];
    const rng = opts.rng ?? Math.random;
    const nowMs = opts.nowMs ?? Date.now();
    const smartWeight = opts.smartWeight ?? true;
    if (smartWeight) {
      return sampleWeighted(
        questions,
        (q) => computeQuestionWeight(stats[makeQuestionKey(q.bankId, q.id)], nowMs),
        count2,
        rng
      );
    }
    return sampleUniform(questions, count2, rng);
  }
  function sampleSequentialQuestions(questions, stats, opts = {}) {
    const cursor = Number.isFinite(opts.cursor) ? Math.max(0, Math.floor(opts.cursor)) : 0;
    const limit = Number.isFinite(opts.limit) ? Math.floor(opts.limit) : Number.POSITIVE_INFINITY;
    const nowMs = opts.nowMs ?? Date.now();
    const sorted = questions.slice().sort((a, b) => a.orderIndex - b.orderIndex);
    const picked = [];
    for (const q of sorted) {
      if (q.orderIndex < cursor) continue;
      if (picked.length >= limit) break;
      const rec = stats[makeQuestionKey(q.bankId, q.id)];
      if (opts.skipMastered && getMasteryStatus(rec, nowMs) === "mastered") continue;
      if (opts.onlyUnseen && rec && rec.attempts > 0) continue;
      picked.push(q);
    }
    const last = picked.length > 0 ? picked[picked.length - 1] : void 0;
    return {
      questions: picked,
      nextCursor: last ? last.orderIndex + 1 : cursor
    };
  }
  function canShuffleOptions(q) {
    if (q.kind !== "choice") return false;
    if (q.options.length <= 2) return false;
    if (q.originType === "判断题") return false;
    for (const opt of q.options) {
      if (ORDER_DEPENDENT_TEXT.test(opt.text)) return false;
    }
    return true;
  }
  function shuffleQuestionOptions(q, rng = Math.random) {
    const copied = q.options.map((opt) => ({ id: opt.id, text: opt.text }));
    if (!canShuffleOptions(q)) return copied;
    return shuffleInPlace(copied, rng);
  }
  function allocateQuota(total, entries) {
    const result = /* @__PURE__ */ new Map();
    const positive = entries.filter((e) => e.weight > 0 && Number.isFinite(e.weight));
    if (positive.length === 0 || total <= 0) return result;
    const sum = positive.reduce((acc, e) => acc + e.weight, 0);
    const remainders = [];
    let assigned = 0;
    for (const e of positive) {
      const exact = total * e.weight / sum;
      const floor = Math.floor(exact);
      result.set(e.key, floor);
      assigned += floor;
      remainders.push({ key: e.key, rem: exact - floor });
    }
    let leftover = total - assigned;
    if (leftover > 0) {
      remainders.sort((a, b) => b.rem - a.rem);
      let i = 0;
      while (leftover > 0 && remainders.length > 0) {
        const entry = remainders[i % remainders.length];
        result.set(entry.key, (result.get(entry.key) ?? 0) + 1);
        leftover -= 1;
        i += 1;
      }
    }
    return result;
  }
  function questionKey(q) {
    return `${q.bankId}::${q.id}`;
  }
  function pickWithinGroup(groupQuestions, quota, typeRatios, rng) {
    if (quota <= 0 || groupQuestions.length === 0) return [];
    const cw = typeRatios ? Math.max(0, typeRatios.choice) : 0;
    const pw = typeRatios ? Math.max(0, typeRatios.proof) : 0;
    if (!typeRatios || cw <= 0 && pw <= 0) {
      return sampleUniform(groupQuestions, quota, rng);
    }
    const choiceQs = groupQuestions.filter((q) => q.kind === "choice");
    const proofQs = groupQuestions.filter((q) => q.kind === "proof");
    const typeQuota = allocateQuota(quota, [
      { key: "choice", weight: cw },
      { key: "proof", weight: pw }
    ]);
    let choiceQuota = Math.min(typeQuota.get("choice") ?? 0, choiceQs.length);
    let proofQuota = Math.min(typeQuota.get("proof") ?? 0, proofQs.length);
    let deficit = quota - choiceQuota - proofQuota;
    if (deficit > 0) {
      const order = cw >= pw ? ["choice", "proof"] : ["proof", "choice"];
      for (const kind of order) {
        if (deficit <= 0) break;
        const spare = kind === "choice" ? choiceQs.length - choiceQuota : proofQs.length - proofQuota;
        const add = Math.min(deficit, Math.max(0, spare));
        if (kind === "choice") choiceQuota += add;
        else proofQuota += add;
        deficit -= add;
      }
    }
    const picked = [
      ...sampleUniform(choiceQs, choiceQuota, rng),
      ...sampleUniform(proofQs, proofQuota, rng)
    ];
    if (picked.length < quota) {
      const pickedSet = new Set(picked.map(questionKey));
      const rest = groupQuestions.filter((q) => !pickedSet.has(questionKey(q)));
      picked.push(...sampleUniform(rest, quota - picked.length, rng));
    }
    return picked;
  }
  function fillRemaining(remaining2, count2, typeRatios, rng) {
    if (count2 <= 0 || remaining2.length === 0) return [];
    const pool = remaining2.slice();
    let useTypes = false;
    let desiredChoice = 0;
    let desiredProof = 0;
    if (typeRatios) {
      const cw = Math.max(0, typeRatios.choice);
      const pw = Math.max(0, typeRatios.proof);
      if (cw > 0 || pw > 0) {
        useTypes = true;
        const q = allocateQuota(count2, [
          { key: "choice", weight: cw },
          { key: "proof", weight: pw }
        ]);
        desiredChoice = q.get("choice") ?? 0;
        desiredProof = q.get("proof") ?? 0;
      }
    }
    const chosen = [];
    while (chosen.length < count2 && pool.length > 0) {
      let preferred = null;
      if (useTypes) {
        const curChoice = chosen.filter((q) => q.kind === "choice").length;
        const curProof = chosen.length - curChoice;
        const defChoice = desiredChoice - curChoice;
        const defProof = desiredProof - curProof;
        if (defChoice > 0 && defProof <= 0) preferred = "choice";
        else if (defProof > 0 && defChoice <= 0) preferred = "proof";
        else if (defChoice > 0 && defProof > 0) preferred = defChoice >= defProof ? "choice" : "proof";
      }
      let candidates2 = pool;
      if (preferred) {
        const typed = pool.filter((q) => q.kind === preferred);
        if (typed.length > 0) candidates2 = typed;
      }
      const pick = candidates2[randIndex(rng, candidates2.length)];
      pool.splice(pool.indexOf(pick), 1);
      chosen.push(pick);
    }
    return chosen;
  }
  function buildExamPaper(opts) {
    const rng = opts.rng ?? Math.random;
    const total = Number.isFinite(opts.total) ? Math.floor(opts.total) : 0;
    if (total <= 0 || opts.pool.length === 0) return [];
    const seen = /* @__PURE__ */ new Set();
    const pool = [];
    for (const q of opts.pool) {
      const key = questionKey(q);
      if (seen.has(key)) continue;
      seen.add(key);
      pool.push(q);
    }
    const target = Math.min(total, pool.length);
    const categoryRatios = opts.categoryRatios;
    const typeRatios = opts.typeRatios;
    if (!categoryRatios && !typeRatios) {
      return sampleUniform(pool, target, rng);
    }
    const groups = [];
    if (categoryRatios) {
      const entries = Object.keys(categoryRatios).map((key) => ({
        key,
        weight: categoryRatios[key] ?? 0
      }));
      const quotaMap = allocateQuota(target, entries);
      if (quotaMap.size === 0) {
        return sampleUniform(pool, target, rng);
      }
      for (const entry of entries) {
        const questions = pool.filter((q) => q.category === entry.key);
        groups.push({ quota: quotaMap.get(entry.key) ?? 0, questions });
      }
    } else {
      groups.push({ quota: target, questions: pool });
    }
    const selected = [];
    const selectedKeys = /* @__PURE__ */ new Set();
    for (const group of groups) {
      const picked = pickWithinGroup(group.questions, group.quota, typeRatios, rng);
      for (const q of picked) {
        const key = questionKey(q);
        if (selectedKeys.has(key)) continue;
        selectedKeys.add(key);
        selected.push(q);
      }
    }
    if (selected.length < target) {
      const remaining2 = pool.filter((q) => !selectedKeys.has(questionKey(q)));
      const filler = fillRemaining(remaining2, target - selected.length, typeRatios, rng);
      for (const q of filler) {
        const key = questionKey(q);
        if (selectedKeys.has(key)) continue;
        selectedKeys.add(key);
        selected.push(q);
      }
    }
    return shuffleInPlace(selected, rng);
  }

  // src/ui/round.ts
  var modeNames = { random: "随机抽题", sequential: "顺序通关", exam: "模拟考场" };
  var keyOf = (q) => makeQuestionKey(q.bankId, q.id);
  var chapterOf = (q) => makeQuestionKey(q.bankId, q.category);
  function displayOptions(q, shuffle = false) {
    if (q.kind === "proof") return [];
    const options = shuffle ? shuffleQuestionOptions(q) : q.options;
    return options.map((o, i) => ({ displayKey: String.fromCharCode(65 + i), origId: o.id, text: o.text }));
  }
  function newItem(question, shuffle) {
    return {
      question,
      displayOptions: displayOptions(question, shuffle),
      selectedOrigIds: [],
      status: "unanswered",
      proofFirstPick: null,
      countedInStats: false,
      autoAddedThisTurn: false,
      graduatedThisTurn: false,
      streakAfterJudge: 0,
      flagged: false
    };
  }
  function deadlineOf(s) {
    return s.createdAt + (s.examDurationMinutes ?? 60) * 6e4;
  }
  function remaining(s, now = Date.now()) {
    return Math.max(0, (s.examDurationMinutes ?? 60) * 60 - Math.floor(((s.submittedAt ?? now) - s.createdAt) / 1e3));
  }
  function snapshot(s) {
    s.updatedAt = Date.now();
    if (s.mode === "exam") s.examRemainingSeconds = remaining(s, s.updatedAt);
    s.flaggedKeys = s.items.filter((it) => it.flagged).map((it) => keyOf(it.question));
    return { ...s, version: 2, items: s.items.map(({ question, ...item }) => ({
      ...item,
      key: keyOf(question),
      bankId: question.bankId,
      questionId: question.id,
      fingerprint: computeFingerprint(question)
    })) };
  }
  function cursorKey(bankId, c) {
    return JSON.stringify([
      bankId,
      c.proofMode,
      [...c.selectedScopedCats].sort(),
      [...c.tags].sort(),
      [...c.originTypes].sort(),
      c.onlyUnseen,
      c.skipMastered
    ]);
  }
  function matches(q, c) {
    return (c.proofMode === "mixed" || c.proofMode === "only_proof" === (q.kind === "proof")) && (c.selectedScopedCats.includes("all") || c.selectedScopedCats.includes(chapterOf(q))) && (c.originTypes.includes("all") || c.originTypes.includes(q.originType)) && (!c.tags.length || q.tags.some((tag) => c.tags.includes(tag)));
  }
  function candidates(banks, c, stats, cursors, now = Date.now()) {
    const sequential = c.mode === "sequential";
    const pool = banks.flatMap((bank) => {
      const filtered = bank.questions.filter((q) => matches(q, c));
      if (sequential) return sampleSequentialQuestions(filtered, stats, { ...c, nowMs: now }).questions;
      if (c.mode === "random" && (c.onlyUnseen || c.skipMastered)) {
        return filtered.filter((q) => {
          const rec = stats[keyOf(q)];
          if (c.onlyUnseen && rec && rec.attempts > 0) return false;
          if (c.skipMastered) {
            const status = getMasteryStatus(rec, now);
            if (status === "mastered" || status === "learning") return false;
          }
          return true;
        });
      }
      return filtered;
    });
    if (!sequential) return pool;
    const rest = pool.filter((q) => q.orderIndex >= (cursors[cursorKey(q.bankId, c)] ?? 0));
    return rest.length ? rest : pool;
  }
  function draw(pool, c, stats) {
    const count2 = c.tier === "all" ? pool.length : c.tier;
    if (c.mode === "sequential") return pool.slice(0, count2);
    if (c.mode === "random") return sampleRandomQuestions(pool, stats, count2, c);
    const categoryRatios = /* @__PURE__ */ Object.create(null);
    let proof = 0;
    for (const q of pool) {
      categoryRatios[q.category] = (categoryRatios[q.category] ?? 0) + 1;
      if (q.kind === "proof") proof++;
    }
    return buildExamPaper({ pool, total: count2, categoryRatios, typeRatios: { choice: pool.length - proof, proof } });
  }

  // src/renderer/math-engine.ts
  var KATEX_BASE_OPTIONS = {
    trust: false,
    strict: false,
    throwOnError: false,
    output: "html"
  };
  function buildKatexOptions(displayMode) {
    return { ...KATEX_BASE_OPTIONS, displayMode };
  }
  var SECTION_MARKER_RE = /【(?:破题|思路|步骤|解析|避坑|易错)】/y;
  var STEP_HEADER_RE = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步|\d+[\.、\)])/;
  var STEP_HEADER_STRICT_RE = /^([①②③④⑤⑥⑦⑧⑨⑩]|第[一二三四五六七八九十\d]+步)/;
  function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function serializeNode(node) {
    const maybeElement = node;
    if (typeof maybeElement.outerHTML === "string") return maybeElement.outerHTML;
    if (typeof XMLSerializer !== "undefined") {
      try {
        return new XMLSerializer().serializeToString(node);
      } catch {
        return "";
      }
    }
    return "";
  }
  function renderMathToHtml(latex, opts) {
    const displayMode = opts?.displayMode ?? false;
    const source = typeof latex === "string" ? latex : String(latex ?? "");
    const win = typeof window !== "undefined" ? window : void 0;
    if (win && win.katex && typeof win.katex.renderToString === "function") {
      try {
        const html = win.katex.renderToString(source, buildKatexOptions(displayMode));
        if (typeof html === "string" && html.length > 0) {
          return { html, engine: "katex" };
        }
      } catch {
      }
    }
    if (win && win.MathRenderer && typeof win.MathRenderer.parseLatexToMathML === "function") {
      try {
        const node = win.MathRenderer.parseLatexToMathML(source, displayMode);
        const html = node ? serializeNode(node) : "";
        if (html.length > 0) {
          return { html, engine: "mathml" };
        }
      } catch {
      }
    }
    return { html: escapeHtml(source), engine: "text" };
  }
  function renderMath(el2, latex, opts) {
    const { html, engine } = renderMathToHtml(latex, opts);
    const span = document.createElement("span");
    span.className = engine === "katex" ? "math-katex" : engine === "mathml" ? "math-mathml" : "math-text";
    if (engine === "text") {
      span.textContent = typeof latex === "string" ? latex : String(latex ?? "");
    } else {
      span.innerHTML = html;
    }
    el2.textContent = "";
    el2.appendChild(span);
  }
  function appendTextWithLineBreaks(container, txt) {
    const lines = txt.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) container.appendChild(document.createElement("br"));
      if (lines[i].length > 0) {
        container.appendChild(document.createTextNode(lines[i]));
      }
    }
  }
  function appendPlainWithBold(container, chunk) {
    const boldRegex = /\*\*([^*]+)\*\*/g;
    let lastIdx = 0;
    let match = boldRegex.exec(chunk);
    while (match !== null) {
      if (match.index > lastIdx) {
        appendTextWithLineBreaks(container, chunk.slice(lastIdx, match.index));
      }
      const strong = document.createElement("strong");
      appendTextWithLineBreaks(strong, match[1]);
      container.appendChild(strong);
      lastIdx = match.index + match[0].length;
      match = boldRegex.exec(chunk);
    }
    if (lastIdx < chunk.length) {
      appendTextWithLineBreaks(container, chunk.slice(lastIdx));
    }
  }
  function closingDelimiter(text, start, delimiter) {
    for (let i = start; i < text.length; i++) {
      if (delimiter === "$" && text[i] === "\n") break;
      if (text[i] === "\\" && text[i + 1] !== "\n") {
        i++;
      } else if (text.startsWith(delimiter, i)) {
        return i;
      }
    }
    return -1;
  }
  function* scanRichText(text) {
    for (let i = 0; i < text.length; ) {
      const ch = text[i];
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "$" || next === "`" || next === "【") {
          yield { kind: "escape", start: i, end: i + 2 };
          i += 2;
        } else {
          i += next === "\\" ? 2 : 1;
        }
      } else if (ch === "$" || ch === "`") {
        const delimiter = text.startsWith("$$", i) ? "$$" : ch;
        const close = closingDelimiter(text, i + delimiter.length, delimiter);
        if (close === -1) {
          i += delimiter.length;
          continue;
        }
        const end = close + delimiter.length;
        const kind = ch === "`" ? "code" : delimiter === "$$" ? "display" : "inline";
        yield { kind, start: i, end };
        i = end;
      } else if (ch === "【") {
        SECTION_MARKER_RE.lastIndex = i;
        if (SECTION_MARKER_RE.test(text)) {
          const end = SECTION_MARKER_RE.lastIndex;
          yield { kind: "section", start: i, end };
          i = end;
        } else {
          i++;
        }
      } else {
        if (ch === "\n") yield { kind: "newline", start: i, end: i + 1 };
        i++;
      }
    }
  }
  function appendRichContent(container, text) {
    let plainStart = 0;
    for (const { kind, start, end } of scanRichText(text)) {
      if (kind === "section" || kind === "newline") continue;
      if (start > plainStart) appendPlainWithBold(container, text.slice(plainStart, start));
      if (kind === "escape") {
        container.appendChild(document.createTextNode(text[start + 1]));
      } else if (kind === "code") {
        const code = document.createElement("code");
        code.className = "inline-code";
        code.textContent = text.slice(start + 1, end - 1);
        container.appendChild(code);
      } else {
        const displayMode = kind === "display";
        const width = displayMode ? 2 : 1;
        const wrap = document.createElement(displayMode ? "div" : "span");
        wrap.className = displayMode ? "math-display-wrap" : "math-inline-wrap";
        renderMath(wrap, text.slice(start + width, end - width).trim(), { displayMode });
        container.appendChild(wrap);
      }
      plainStart = end;
    }
    if (plainStart < text.length) appendPlainWithBold(container, text.slice(plainStart));
  }
  function appendRichBlocks(container, text) {
    let lineStart = 0;
    let paragraphStart = -1;
    let list;
    let display;
    function flushParagraph(end) {
      if (paragraphStart < 0) return;
      const paragraph = document.createElement("div");
      paragraph.className = "exp-para";
      appendRichContent(paragraph, text.slice(paragraphStart, end).trim());
      container.appendChild(paragraph);
      paragraphStart = -1;
    }
    function finishLine(end) {
      const line = text.slice(lineStart, end).trim();
      if (line.startsWith("- ") || line.startsWith("• ")) {
        flushParagraph(lineStart);
        if (!list) {
          list = document.createElement("ul");
          list.className = "exp-list";
          container.appendChild(list);
        }
        const item = document.createElement("li");
        item.className = "exp-list-item";
        appendRichContent(item, line.slice(2));
        list.appendChild(item);
        return;
      }
      list = void 0;
      if (!line) {
        flushParagraph(lineStart);
      } else if (display && display.end - display.start === line.length) {
        flushParagraph(lineStart);
        appendRichContent(container, line);
      } else if (paragraphStart < 0) {
        paragraphStart = lineStart;
      }
    }
    for (const token of scanRichText(text)) {
      if (token.kind === "display") display = token;
      if (token.kind === "newline") {
        finishLine(token.start);
        lineStart = token.end;
        display = void 0;
      }
    }
    finishLine(text.length);
    flushParagraph(text.length);
  }
  function renderRichText(el2, text) {
    el2.textContent = "";
    appendRichContent(el2, String(text ?? ""));
  }
  function splitStepsPreservingDisplayMath(bodyText) {
    const result = [];
    let buffer = [];
    let lineStart = 0;
    let displayStart = -1;
    const finishLine = (end) => {
      const line = bodyText.slice(lineStart, end).trim();
      if (!line) return;
      const startsWithDisplay = displayStart >= lineStart && !bodyText.slice(lineStart, displayStart).trim();
      if (buffer.length && (STEP_HEADER_RE.test(line) || !startsWithDisplay && !STEP_HEADER_STRICT_RE.test(buffer[0]))) {
        result.push(buffer.join("\n"));
        buffer = [];
      }
      buffer.push(line);
    };
    for (const token of scanRichText(bodyText)) {
      if (token.kind === "display" && displayStart < lineStart) displayStart = token.start;
      if (token.kind === "newline") {
        finishLine(token.start);
        lineStart = token.end;
      }
    }
    finishLine(bodyText.length);
    if (buffer.length > 0) result.push(buffer.join("\n"));
    return result;
  }
  var STEP_SUBLINE_MIN_LENGTH = 95;
  var SUBLINE_MIN_PIECE_LENGTH = 12;
  function splitStepSublines(line) {
    if (line.includes("\n") || line.length <= STEP_SUBLINE_MIN_LENGTH) return [line];
    const protectedRanges = [];
    for (const token of scanRichText(line)) {
      if (token.kind === "code" || token.kind === "inline" || token.kind === "display") {
        protectedRanges.push([token.start, token.end]);
      }
    }
    const boldRegex = /\*\*([^*]+)\*\*/g;
    for (let match = boldRegex.exec(line); match !== null; match = boldRegex.exec(line)) {
      protectedRanges.push([match.index, match.index + match[0].length]);
    }
    const clauses = [];
    let start = 0;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] !== "；") continue;
      if (protectedRanges.some(([from, to]) => i >= from && i < to)) continue;
      clauses.push(line.slice(start, i + 1));
      start = i + 1;
    }
    if (start < line.length) clauses.push(line.slice(start));
    if (clauses.length < 2) return [line];
    const merged = [];
    for (const clause of clauses) {
      const previous = merged[merged.length - 1];
      if (previous !== void 0 && clause.trim().length < SUBLINE_MIN_PIECE_LENGTH) {
        merged[merged.length - 1] = previous + clause;
      } else {
        merged.push(clause);
      }
    }
    if (merged.length > 1 && merged[0].trim().length < SUBLINE_MIN_PIECE_LENGTH) {
      merged[1] = merged[0] + merged[1];
      merged.shift();
    }
    if (merged.length < 2 || merged.some((clause) => clause.trim().length < SUBLINE_MIN_PIECE_LENGTH)) {
      return [line];
    }
    return merged;
  }
  function appendStepItem(container, stepLine) {
    const sItem = document.createElement("div");
    sItem.className = "exp-step-item";
    const clauses = splitStepSublines(stepLine);
    if (clauses.length < 2) {
      appendRichContent(sItem, stepLine);
    } else {
      for (const clause of clauses) {
        const subline = document.createElement("div");
        subline.className = "exp-subline";
        appendRichContent(subline, clause);
        sItem.appendChild(subline);
      }
    }
    container.appendChild(sItem);
  }
  function renderStructuredExplanation(el2, raw, { collapsePitfall = true } = {}) {
    el2.textContent = "";
    const text = String(raw ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) {
      const emptyTip = document.createElement("p");
      emptyTip.className = "exp-plain-line muted-text";
      emptyTip.textContent = "本题暂无详细文字解析，请对照上方标绿的正确答案核对。";
      el2.appendChild(emptyTip);
      return;
    }
    const sections = [];
    let lastPos = 0;
    let tag = "步骤";
    for (const token of scanRichText(text)) {
      if (token.kind !== "section") continue;
      const body = text.slice(lastPos, token.start).trim();
      if (body) sections.push({ tag, body });
      tag = text.slice(token.start + 1, token.end - 1);
      lastPos = token.end;
    }
    if (lastPos === 0) {
      if (!collapsePitfall) {
        appendRichBlocks(el2, text);
        return;
      }
      const paragraphs = splitStepsPreservingDisplayMath(text);
      for (const paragraph of paragraphs) {
        const line = paragraph.trim();
        if (!line) continue;
        appendStepItem(el2, line);
      }
      return;
    }
    const tailBody = text.slice(lastPos).trim();
    if (tailBody) sections.push({ tag, body: tailBody });
    for (const sec of sections) {
      let typeClass = "steps";
      let labelText = "📝 详细过程";
      if (sec.tag === "破题" || sec.tag === "思路") {
        typeClass = "idea";
        labelText = sec.tag === "思路" ? "💡 思路点拨" : "💡 破题思路";
      } else if (sec.tag === "避坑" || sec.tag === "易错") {
        typeClass = "pitfall";
        labelText = sec.tag === "易错" ? "⚠️ 易错点" : collapsePitfall ? "⚠️ 易错避坑（点击查看）" : "⚠️ 易错避坑";
      }
      const collapsible = typeClass === "pitfall" && collapsePitfall;
      const block = document.createElement(collapsible ? "details" : "div");
      block.className = `exp-section exp-section-${typeClass}`;
      if (collapsible) {
        block.className += " exp-pitfall-toggle";
        block.open = false;
      }
      const badge = document.createElement(collapsible ? "summary" : "div");
      badge.className = "exp-section-label";
      badge.textContent = labelText;
      block.appendChild(badge);
      const bodyWrap = document.createElement("div");
      bodyWrap.className = "exp-section-body";
      if (typeClass === "steps") {
        const stepLines = splitStepsPreservingDisplayMath(sec.body);
        for (const stepLine of stepLines) {
          appendStepItem(bodyWrap, stepLine);
        }
      } else {
        appendRichBlocks(bodyWrap, sec.body);
      }
      block.appendChild(bodyWrap);
      el2.appendChild(block);
    }
  }
  function renderChoiceExplanation(el2, content) {
    const solution = content.solution?.trim();
    if (!solution) return renderStructuredExplanation(el2, content.explanation ?? "");
    el2.textContent = "";
    const standard = document.createElement("div");
    standard.className = "exp-standard-solution";
    appendRichBlocks(standard, solution);
    el2.appendChild(standard);
    const explanation2 = content.explanation?.trim();
    if (!explanation2) return;
    const details = document.createElement("details");
    details.className = "exp-detail-toggle";
    details.open = false;
    const summary = document.createElement("summary");
    summary.className = "exp-detail-summary";
    summary.textContent = "💡 思路点拨与易错分析";
    details.appendChild(summary);
    const body = document.createElement("div");
    body.className = "exp-detail-body";
    renderStructuredExplanation(body, explanation2, { collapsePitfall: false });
    details.appendChild(body);
    el2.appendChild(details);
  }
  function safeImageSrc(value) {
    if (typeof value !== "string") return null;
    const src = value.trim();
    const header2 = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.exec(src);
    if (header2) {
      const payload = src.slice(header2[0].length);
      return payload.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(payload) ? src : null;
    }
    let path = src;
    if (src.includes("%")) {
      try {
        path = decodeURIComponent(src);
      } catch {
        return null;
      }
    }
    if (/^[\s/]|[\u0000-\u001f\u007f\\:%?#<>"]|(?:^|\/)\.\.(?:\/|$)/.test(path)) return null;
    return /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i.test(path) ? src : null;
  }
  function renderImageGallery(el2, images, onZoom) {
    el2.textContent = "";
    let count2 = 0;
    for (const image of Array.isArray(images) ? images : []) {
      const src = safeImageSrc(image);
      if (!src) continue;
      const index = count2++;
      const img = document.createElement("img");
      img.className = "q-image";
      img.setAttribute("loading", "lazy");
      img.setAttribute("alt", `题目配图 ${index + 1}`);
      img.setAttribute("src", src);
      if (onZoom) {
        const zoom = document.createElement("button");
        zoom.type = "button";
        zoom.className = "q-image-button";
        zoom.setAttribute("aria-label", `放大查看题目配图 ${index + 1}`);
        zoom.addEventListener("click", () => onZoom(src, index));
        zoom.appendChild(img);
        el2.appendChild(zoom);
      } else {
        el2.appendChild(img);
      }
    }
  }

  // src/ui/dom.ts
  function el(tag, className = "", ...children) {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...children);
    return node;
  }
  function row(...children) {
    return el("div", "row", ...children);
  }
  function muted(text) {
    return el("span", "muted", text);
  }
  function button(label, action, className = "", disabled = false) {
    const node = el("button", className, label);
    node.type = "button";
    node.disabled = disabled;
    node.onclick = action;
    return node;
  }
  function chip(label, active, action) {
    const node = button(label, action, "chip");
    node.setAttribute("aria-pressed", String(active));
    return node;
  }
  function toggle(label, checked, change) {
    const input = el("input");
    input.type = "checkbox";
    input.checked = checked;
    input.onchange = () => change(input.checked);
    return el("label", "toggle", input, label);
  }
  function select(label, choices3, value, change) {
    const node = el("select");
    node.setAttribute("aria-label", label);
    for (const [id, title] of choices3) node.add(new Option(title, id));
    node.value = value;
    node.onchange = () => change(node.value);
    return node;
  }
  function search(placeholder, delay, change) {
    const input = el("input");
    input.type = "search";
    input.placeholder = placeholder;
    input.setAttribute("aria-label", placeholder);
    let timer;
    function cancel() {
      clearTimeout(timer);
      timer = void 0;
    }
    function flush() {
      if (timer === void 0) return false;
      cancel();
      if (!input.isConnected) return false;
      change(input.value.trim().toLowerCase());
      return true;
    }
    input.oninput = () => {
      cancel();
      timer = window.setTimeout(flush, delay);
    };
    return Object.assign(input, { flush, cancel });
  }
  function pager(page, pages, change) {
    const nav2 = el("nav", "pager");
    if (pages > 1) nav2.append(
      button("上一页", () => change(page - 1), "", page <= 1),
      muted(`第 ${page} / ${pages} 页`),
      button("下一页", () => change(page + 1), "", page >= pages)
    );
    return nav2;
  }
  function percent(value) {
    return `${Math.round(value * 100)}%`;
  }
  function clock(seconds) {
    return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");
  }
  function progress(value) {
    const bar = el("progress");
    bar.value = value;
    return bar;
  }

  // src/ui/toast.ts
  function toast(message, undo) {
    const node = el("div", "toast", message);
    const timer = window.setTimeout(() => node.remove(), undo ? 4500 : 3200);
    if (undo) node.append(button("撤销", () => {
      clearTimeout(timer);
      node.remove();
      undo();
    }));
    document.getElementById("toasts").append(node);
  }

  // src/ui/question.ts
  function rich(text, className = "") {
    const node = el("div", className);
    renderRichText(node, text);
    return node;
  }
  function gallery(images) {
    const node = el("div", "gallery");
    renderImageGallery(node, images, lightbox);
    return node;
  }
  function stem(q, number) {
    const type = q.mode === "proof" ? "证明" : q.mode === "single" ? "单选" : "多选";
    const meta = row(
      el("span", "pill", `${number} · ${type}`),
      muted(`${q.category} · ${q.originType}`),
      ...q.tags.map((t) => el("span", "tag", t))
    );
    const node = el("div", "statement", meta, rich(q.stem, "stem"));
    if (q.images) node.append(gallery(q.images));
    return node;
  }
  function matchesKeyword(q, keyword, note = "") {
    if (!keyword) return true;
    const fields2 = [q.id, q.stem, q.category, q.sourceRef, ...q.tags, note];
    if (q.kind === "choice") fields2.push(q.solution ?? "", q.explanation, ...q.options.map((o) => o.text));
    else fields2.push(q.keyIdea, ...q.proofSteps, ...q.checkPoints);
    return fields2.some((text) => text.toLowerCase().includes(keyword));
  }
  function choices2(q, options, picks, reveal, pick) {
    const list = el("div", "choices");
    if (q.kind !== "choice") return list;
    for (const { displayKey, origId, text } of options) {
      const selected = picks.includes(origId);
      const node = pick && !reveal ? button("", () => pick(origId)) : el("div");
      node.className = "choice";
      node.classList.toggle("picked", selected);
      if (pick) node.setAttribute("aria-pressed", String(selected));
      node.append(el("strong", "letter", displayKey), rich(text));
      if (reveal) {
        const correct = q.correctOptionIds.includes(origId);
        if (correct || selected) node.classList.add(correct ? "right" : "wrong");
        if (selected) node.append(el("small", "", "已选"));
      }
      list.append(node);
    }
    return list;
  }
  function explanation(q, options = displayOptions(q)) {
    const panel = el("div", "explanation");
    if (q.kind === "choice") {
      const answer = options.filter((o) => q.correctOptionIds.includes(o.origId)).map((o) => o.displayKey);
      const body = el("div", "solution");
      renderChoiceExplanation(body, { solution: q.solution, explanation: q.explanation });
      panel.append(el("strong", "answer", `正确答案：${answer.join("、")}`), body);
    } else {
      if (q.keyIdea) panel.append(el("h3", "", "关键思路"), rich(q.keyIdea));
      panel.append(el("h3", "", "证明过程"), ...q.proofSteps.map((step) => rich(step)));
      if (q.checkPoints.length) panel.append(el("h3", "", "采分核对点"), ...q.checkPoints.map((point) => rich(`· ${point}`)));
    }
    if (q.explanationImages) panel.append(gallery(q.explanationImages));
    return panel;
  }
  var noteDrafts = /* @__PURE__ */ new WeakMap();
  function flushNoteDrafts(app2) {
    const drafts = noteDrafts.get(app2);
    if (!drafts) return;
    for (const [key, { q, text }] of drafts) {
      if (text !== (app2.stats[key]?.note ?? "")) app2.note(q, text);
      drafts.delete(key);
    }
  }
  function noteEditor(app2, q, onEdit) {
    const text = el("textarea");
    text.rows = 3;
    text.placeholder = "记录思路或易错点，支持 $公式$";
    text.setAttribute("aria-label", "个人笔记");
    const key = keyOf(q);
    text.value = noteDrafts.get(app2)?.get(key)?.text ?? app2.stats[key]?.note ?? "";
    const preview = el("div", "preview");
    preview.hidden = true;
    text.onblur = () => flushNoteDrafts(app2);
    text.oninput = () => {
      let drafts = noteDrafts.get(app2);
      if (!drafts) noteDrafts.set(app2, drafts = /* @__PURE__ */ new Map());
      if (text.value === (app2.stats[key]?.note ?? "")) drafts.delete(key);
      else drafts.set(key, { q, text: text.value });
      onEdit?.();
      if (!preview.hidden) renderRichText(preview, text.value);
    };
    const show = button("公式预览", () => {
      preview.hidden = !preview.hidden;
      show.textContent = preview.hidden ? "公式预览" : "收起预览";
      if (!preview.hidden) renderRichText(preview, text.value);
    }, "link");
    return el("div", "notes", el(
      "div",
      "between",
      el("h3", "", "个人笔记"),
      row(show, button("保存笔记", () => {
        flushNoteDrafts(app2);
        toast("笔记已保存");
      }, "link"))
    ), text, preview);
  }

  // src/ui/modals.ts
  function modal(title, style = "") {
    const dialog = el("dialog", style);
    dialog.setAttribute("aria-label", title);
    dialog.append(el("div", "between", el("h2", "", title), button("关闭", () => dialog.close(), "link")));
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    return dialog;
  }
  function confirmDialog(title, text) {
    const dialog = modal(title);
    dialog.append(el("p", "", text), row(button("取消", () => dialog.close()), button("确认", () => dialog.close("yes"), "primary")));
    return new Promise((resolve) => {
      dialog.onclose = () => resolve(dialog.returnValue === "yes");
      dialog.showModal();
    });
  }
  function restoreDialog(fileName) {
    const dialog = modal("恢复学习备份？");
    let mode = "replace";
    const choose = el("select");
    choose.setAttribute("aria-label", "恢复方式");
    choose.add(new Option("覆盖恢复 (Replace)", "replace"), new Option("智能合并 (Merge)", "merge"));
    const detail = el("p", "muted");
    const confirm = button("覆盖恢复", () => dialog.close("yes"), "primary");
    const sync = () => {
      confirm.textContent = mode === "replace" ? "覆盖恢复" : "智能合并";
      detail.textContent = mode === "replace" ? "将覆盖本地记录、偏好及备份中的导入题库、流水与进度，并清除未完成会话。" : "将合并学习记录、笔记、作答流水、顺序进度与导入题库；保留本地偏好和未完成会话，冲突的笔记会拼接保留。";
    };
    choose.onchange = () => {
      mode = choose.value === "merge" ? "merge" : "replace";
      sync();
    };
    sync();
    dialog.append(
      el("p", "", `备份文件：${fileName}`),
      choose,
      detail,
      row(button("取消", () => dialog.close()), confirm)
    );
    return new Promise((resolve) => {
      dialog.onclose = () => resolve(dialog.returnValue === "yes" ? mode : null);
      dialog.showModal();
    });
  }
  function lightbox(src, index) {
    const safe = safeImageSrc(src);
    if (!safe) return;
    const dialog = modal(`配图 ${index + 1}`, "lightbox");
    const img = el("img");
    img.alt = `配图 ${index + 1}`;
    img.src = safe;
    const zoom = el("button", "zoom", img);
    zoom.type = "button";
    zoom.setAttribute("aria-label", `切换配图 ${index + 1} 实际大小`);
    zoom.setAttribute("aria-pressed", "false");
    zoom.onclick = () => {
      const actual = img.classList.toggle("actual-size");
      zoom.setAttribute("aria-pressed", String(actual));
    };
    dialog.append(zoom);
    dialog.showModal();
  }
  function printModal(print) {
    const dialog = modal("选择打印模板");
    const templates = [
      ["questions_only", "纯试卷 · 仅题目与答题横线"],
      ["with_explanations", "学习版 · 逐题答案、解析与笔记"],
      ["answer_key_end", "卷末答案 · 题目在前，答案与解析另起一页"]
    ];
    for (const [id, title] of templates) {
      const option = button(title, () => {
        dialog.close();
        void print(id);
      });
      option.value = id;
      dialog.append(option);
    }
    dialog.showModal();
  }
  function download(name, content) {
    const link = el("a");
    const type = name.endsWith(".js") ? "text/javascript" : "application/json";
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1e3);
  }
  async function downloadBackup(app2) {
    flushNoteDrafts(app2);
    const backup = await app2.exportBackup();
    download("pocket-quiz-backup.json", JSON.stringify(backup));
    return backup;
  }
  async function exportBanks(app2, manifest) {
    const allEntries = [...app2.entries.values()];
    const entries = manifest ? allEntries.filter((entry) => entry.source !== "local") : allEntries;
    const embedded = manifest ? entries.filter((e) => !e.chunkFile) : entries;
    const banks = await app2.ensureBanksLoaded(embedded.map((e) => e.bankId));
    const catalog = banks.map((b) => ({ fileName: b.fileName, bank: { ...b.rawObject ?? b, bankId: b.bankId, title: b.title } }));
    const lines = [];
    if (manifest) lines.push(`window.__PORTABLE_QUIZ_MANIFEST__ = ${JSON.stringify({ version: 2, generatedAt: (/* @__PURE__ */ new Date()).toISOString(), banks: entries })};`);
    if (!manifest || catalog.length) lines.push(`window.__PORTABLE_QUIZ_CATALOG__ = ${JSON.stringify(catalog)};`);
    download(manifest ? "_manifest.js" : "_catalog.js", lines.join("\n").replace(/</g, "\\u003c"));
  }
  function report(bank) {
    const result = inspectBankQuality(bank);
    const node = el(
      "section",
      "report",
      el("h3", "", bank.title),
      muted(`${result.totalQuestions} 题 · 选择 ${result.choiceCount} · 证明 ${result.proofCount} · 警告 ${result.warnings.length} · issues ${result.issuesCount}`)
    );
    const list = el("ul");
    for (const warning3 of result.warnings) list.append(el("li", "", `${warning3.code} · ${warning3.message}`));
    const raw = bank.rawObject;
    for (const [i, issue] of bank.issues.entries()) {
      const text = issue.message || JSON.stringify(raw?.issues?.[i] ?? issue);
      list.append(el("li", "", `issues · ${issue.questionId ?? ""} ${issue.code} · ${text}`));
    }
    if (list.childElementCount) node.append(list);
    return node;
  }
  var backendNames = { indexeddb: "IndexedDB", localstorage: "localStorage", memory: "仅内存", "local-file": "本地硬盘 JSON" };
  var protocolNames = { file: "本地文件 (file://)", http: "HTTP", https: "HTTPS", other: "未知" };
  var statusNames = { persistent: "正常持久化", degraded: "已降级", corrupt: "存档损坏（只读保护）" };
  function savedTime(timestamp) {
    return timestamp ? new Date(timestamp).toLocaleString() : "尚未保存";
  }
  function dataModal(app2) {
    flushNoteDrafts(app2);
    const dialog = modal("题库与存档", "data-modal");
    const error = el("div", "danger");
    error.setAttribute("role", "alert");
    const inspection = el("div", "stack");
    const healthBox = el("div", "storage-health");
    let requestGeneration = 0;
    let mutationTail = Promise.resolve();
    async function run(action, token = requestGeneration) {
      error.textContent = "";
      try {
        await action();
      } catch (e) {
        if (!dialog.open || token !== requestGeneration) return;
        error.textContent = String(e);
        error.scrollIntoView({ block: "nearest" });
      }
    }
    function exclusive(token, action) {
      const next = mutationTail.then(async () => {
        if (!dialog.open || token !== requestGeneration) return;
        await action();
      });
      mutationTail = next.then(() => void 0, () => void 0);
      return next;
    }
    function renderHealth(health) {
      const persistence = health.backend === "local-file" ? `数据文件：${app2.storage.localDataFile ?? "data/progress.json"}（本地硬盘 JSON，已忽略 Git）` : `持久性：${health.persisted === true ? "浏览器已授予持久存储" : health.persisted === false ? "浏览器可能在空间不足时清理" : "由浏览器管理"}`;
      const details = el(
        "div",
        "stack",
        el("strong", "", `存储状态：${statusNames[health.status]}`),
        muted(`后端：${backendNames[health.backend]} · 环境：${protocolNames[health.protocol]}`),
        muted(`${persistence} · 最近成功保存：${savedTime(health.lastSavedAt)}`),
        muted(`最近导出备份：${savedTime(health.lastBackupAt)}`)
      );
      if (health.lastError) details.append(el("span", "danger", `最近错误：${health.lastError}`));
      if (health.backend === "local-file" && health.status === "degraded") {
        const actions = [];
        if (health.localErrorReason === "revision_conflict") {
          actions.push(button("刷新加载硬盘最新进度", () => {
            globalThis.location?.reload();
          }, "primary"));
        } else if (health.localErrorReason === "disconnected") {
          actions.push(button("重试连接", () => run(() => app2.retryLocalStorage().then(() => void 0))));
        }
        actions.push(button("紧急导出备份", () => run(() => downloadBackup(app2).then(() => void 0)), "primary"));
        details.append(row(...actions));
      } else if (health.status !== "persistent" || health.backend === "memory") {
        details.append(row(button("紧急导出备份", () => run(() => downloadBackup(app2).then(() => void 0)), "primary")));
      }
      healthBox.replaceChildren(details);
    }
    const unsubscribe = app2.storage.onHealthChange(renderHealth);
    dialog.addEventListener("close", () => {
      requestGeneration++;
      unsubscribe();
    }, { once: true });
    const inspect = (files) => {
      const token = ++requestGeneration;
      return run(async () => {
        if (!dialog.open || token !== requestGeneration) return;
        inspection.replaceChildren();
        const banks = [];
        for (const file of Array.from(files)) {
          const text = await file.text();
          if (!dialog.open || token !== requestGeneration) return;
          const raw = parseBankJsonSafely(text);
          const bank = normalizeAndValidateBank(raw, file.name, "import");
          if (!bank.questions.length) throw new Error(`${file.name} 没有可练习题目。`);
          banks.push(bank);
        }
        const used = new Set(app2.entries.keys());
        for (const bank of disambiguateDuplicateBanks(banks)) {
          const rawId = bank.bankId.startsWith("import:") ? bank.bankId.slice(7) : bank.bankId;
          const base = `import:${rawId}`;
          let id = base;
          for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
          if (id !== base) {
            bank.title = `${bank.baseTitle || bank.title} (${id})`;
          }
          bank.bankId = id;
          bank.source = "import";
          for (const q of bank.questions) {
            q.bankId = id;
            q.bankTitle = bank.title;
          }
          used.add(id);
        }
        if (!dialog.open || token !== requestGeneration) return;
        const commit = button("确认导入", () => {
          void run(() => exclusive(token, async () => {
            commit.disabled = true;
            try {
              await app2.addBanks(banks);
              if (dialog.open) dialog.close();
            } finally {
              commit.disabled = false;
            }
          }), token);
        }, "primary");
        inspection.replaceChildren(el("h2", "", "题库质检报告"), ...banks.map(report), commit);
      }, token);
    };
    const input = el("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.multiple = true;
    input.onchange = () => {
      if (input.files?.length) void inspect(input.files);
    };
    const drop = el("label", "dropzone", "导入新题库 JSON · 拖到这里或选择文件", input);
    drop.ondragover = (e) => {
      e.preventDefault();
      drop.classList.add("over");
    };
    drop.ondragleave = () => drop.classList.remove("over");
    drop.ondrop = (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      if (e.dataTransfer?.files.length) void inspect(e.dataTransfer.files);
    };
    const backup = el("input");
    backup.type = "file";
    backup.accept = input.accept;
    backup.onchange = () => {
      const token = ++requestGeneration;
      const file = backup.files?.[0];
      backup.value = "";
      if (!file) return;
      void run(async () => {
        const text = await file.text();
        if (!dialog.open || token !== requestGeneration) return;
        let data2;
        try {
          data2 = JSON.parse(text);
        } catch {
          throw new Error(`${file.name} 不是有效的 JSON 备份文件。`);
        }
        if (!dialog.open || token !== requestGeneration) return;
        const mode = await restoreDialog(file.name);
        if (!mode || !dialog.open || token !== requestGeneration) return;
        await exclusive(token, async () => {
          await app2.restore(data2, mode);
          if (dialog.open) dialog.close();
        });
      }, token);
    };
    dialog.append(
      drop,
      error,
      inspection,
      el("h3", "", "题库分发"),
      muted("清单需与原有分片一起分发，网页导入的题库会嵌入清单。旧版目录包含全部题目。"),
      row(
        button("导出 _manifest.js", () => run(() => exportBanks(app2, true))),
        button("导出 _catalog.js", () => run(() => exportBanks(app2, false)))
      ),
      el("h3", "divider", "学习存档"),
      healthBox,
      muted("备份含记录、偏好、流水、顺序进度、未完成会话、导入题库及题库依赖。"),
      row(
        button("导出完整备份", () => run(() => downloadBackup(app2).then(() => void 0)), "primary"),
        button("重置学习记录", () => {
          const token = requestGeneration;
          void run(async () => {
            if (!await confirmDialog("重置全部学习记录？", "将删除错题、笔记、作答记录、顺序游标与未完成会话。保留题库和偏好。此操作不可撤销。")) return;
            if (!dialog.open || token !== requestGeneration) return;
            await exclusive(token, () => app2.resetStats());
            if (dialog.open) dialog.close();
          }, token);
        }, "danger")
      ),
      el("label", "row", "恢复备份", backup)
    );
    dialog.showModal();
  }

  // src/ui/state.ts
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = () => {
        script.remove();
        resolve();
      };
      script.onerror = () => {
        script.remove();
        reject(new Error(`无法读取 ${src}，请刷新题库目录。`));
      };
      document.head.append(script);
    });
  }
  function counts(names) {
    const totals = /* @__PURE__ */ new Map();
    for (const name of names) totals.set(name, (totals.get(name) ?? 0) + 1);
    return Array.from(totals, ([name, count2]) => ({ name, count: count2 }));
  }
  function metadata(bank) {
    const { bankId, source, subject: subject2, fileName, title, description, bankVersion, questions } = bank;
    const totalCount = questions.length;
    const proofCount = questions.filter((q) => q.kind === "proof").length;
    return {
      bankId,
      source,
      subject: subject2,
      fileName,
      title,
      description,
      bankVersion,
      chunkFile: "",
      totalCount,
      proofCount,
      choiceCount: totalCount - proofCount,
      issuesCount: bank.issues.length,
      categories: counts(questions.map((q) => q.category)),
      originTypes: counts(questions.map((q) => q.originType)),
      tags: counts(questions.flatMap((q) => q.tags))
    };
  }
  function isOrphanKey(key) {
    return !!parseQuestionKey(key)?.questionId.startsWith("~orphan:");
  }
  var ALL_SUBJECTS = "__all__";
  var RESERVED_SUBJECTS = ["大学化学"];
  function subjectOfEntry(entry) {
    const name = entry.subject.trim() || entry.fileName.split("/").slice(0, -1)[0];
    return name && name !== ALL_SUBJECTS ? name : "默认学科";
  }
  function withoutWrongBook(record2) {
    return { ...record2, inWrongBook: false, wrongReason: "", addedAt: 0, wrongStreak: 0, wbRightStreak: 0 };
  }
  var AppState = class {
    constructor(refresh, updateHeader2, env) {
      this.refresh = refresh;
      this.updateHeader = updateHeader2;
      this.entries = /* @__PURE__ */ new Map();
      this.banks = /* @__PURE__ */ new Map();
      this.pending = /* @__PURE__ */ new Map();
      this.expectations = /* @__PURE__ */ new Map();
      this.rawBankIds = /* @__PURE__ */ new Map();
      this.questions = /* @__PURE__ */ new Map();
      this.loadingGeneration = 0;
      this.navGeneration = 0;
      this.configRevision = 0;
      this.resuming = false;
      this.prefs = { ...DEFAULT_USER_PREFS };
      this.stats = /* @__PURE__ */ Object.create(null);
      this.log = [];
      this.cursors = /* @__PURE__ */ Object.create(null);
      this.tags = [];
      this.browseInitialLevel = "";
      this.session = null;
      this.savedSession = null;
      this.view = "home";
      this.statsRevision = 0;
      this.launching = false;
      this.storage = createStorageAdapter(env);
    }
    async init() {
      window.__PQ_REGISTER_BANK__ = (fileName, bank) => this.registerBank(fileName, bank);
      const needsCatalog = () => {
        const manifest = window.__PORTABLE_QUIZ_MANIFEST__;
        const localManifest = window.__PORTABLE_QUIZ_LOCAL_MANIFEST__;
        return !!window.__PORTABLE_QUIZ_CATALOG__ ? false : !manifest && !localManifest || !!manifest?.banks.some((entry) => !entry.chunkFile) || !!localManifest?.banks.some((entry) => !entry.chunkFile);
      };
      if (needsCatalog()) {
        try {
          await loadScript("./banks/_catalog.js");
        } catch (error) {
          toast(String(error));
        }
      }
      this.storage.setBankDependencies(this.preloadedDependencies());
      try {
        await this.storage.migrateV1ToV2();
      } catch (error) {
        toast(`旧版数据迁移失败：${error}`);
      }
      await this.readStorage();
      const notice = this.storage.takeBootstrapNotice();
      if (notice) toast(notice);
      const warning3 = this.storage.takeBootstrapWarning();
      if (warning3) toast(warning3);
    }
    registerBank(fileName, bank) {
      for (const expectation of this.expectations.values()) {
        if (expectation.generation === this.loadingGeneration && expectation.fileName === fileName) {
          expectation.value = bank;
          return;
        }
      }
    }
    allocateId(rawId, used, prefix = "") {
      const base = `${prefix}${rawId}`;
      let id = base;
      for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
      used.add(id);
      return id;
    }
    preloadedDependencies() {
      const dependencies2 = [];
      const add = (entry, source, prefix = "") => dependencies2.push({
        bankId: `${prefix}${entry.bankId}`,
        source,
        bankVersion: entry.bankVersion ?? ""
      });
      for (const entry of window.__PORTABLE_QUIZ_MANIFEST__?.banks ?? []) add(entry, "manifest");
      for (const entry of window.__PORTABLE_QUIZ_LOCAL_MANIFEST__?.banks ?? []) add(entry, "local", "local:");
      if (!window.__PORTABLE_QUIZ_MANIFEST__) {
        for (const item of window.__PORTABLE_QUIZ_CATALOG__ ?? []) {
          const bank = item.bank;
          if (bank && typeof bank === "object") dependencies2.push({
            bankId: String(bank.bankId ?? item.fileName),
            source: "catalog",
            bankVersion: String(bank.bankVersion ?? "")
          });
        }
      }
      return dependencies2;
    }
    async readStorage() {
      const data2 = await this.storage.loadData();
      this.stats = data2.stats;
      this.prefs = data2.prefs;
      this.log = data2.attemptLog;
      this.cursors = data2.sequentialCursors;
      this.savedSession = data2.activeSession?.items.length && !data2.activeSession.finished ? data2.activeSession : null;
      this.session = null;
      this.loadingGeneration++;
      this.expectations.clear();
      this.entries.clear();
      this.banks.clear();
      this.questions.clear();
      this.pending.clear();
      this.rawBankIds.clear();
      this.batchMigration = { changed: false };
      try {
        const manifest = window.__PORTABLE_QUIZ_MANIFEST__;
        const localManifest = window.__PORTABLE_QUIZ_LOCAL_MANIFEST__;
        const catalog = window.__PORTABLE_QUIZ_CATALOG__ ?? [];
        const used = /* @__PURE__ */ new Set();
        const embedded = [];
        const unresolved = [];
        const addManifest = (entries, source, prefix) => {
          for (const entry of entries) {
            const rawId = String(entry.bankId);
            const id = this.allocateId(rawId, used, prefix);
            this.rawBankIds.set(id, rawId);
            const stored = { ...entry, bankId: id, source };
            this.entries.set(id, stored);
            if (entry.chunkFile) continue;
            const item = catalog.find(({ bank }) => bank && typeof bank === "object" && "bankId" in bank && bank.bankId === rawId) ?? catalog.find((c) => c.fileName === entry.fileName);
            if (!item) {
              unresolved.push(entry.fileName || rawId);
              this.entries.delete(id);
              this.rawBankIds.delete(id);
              continue;
            }
            embedded.push(normalizeAndValidateBank(item.bank, item.fileName, source === "local" ? "local" : "catalog", id));
          }
        };
        if (manifest) addManifest(manifest.banks, "manifest", "");
        if (localManifest) addManifest(localManifest.banks, "local", "local:");
        if (!manifest && !localManifest) {
          for (const { bank, fileName } of catalog) embedded.push(normalizeAndValidateBank(bank, fileName, "catalog"));
          for (const bank of disambiguateDuplicateBanks(embedded)) this.cache(bank);
        } else {
          for (const bank of embedded) this.cache(bank);
        }
        if (unresolved.length) toast(`缺少 _catalog.js，未能载入 ${unresolved.length} 套内嵌题库：${unresolved.slice(0, 3).join("、")}`);
        for (const bank of data2.extraBanks) this.cache(this.imported(bank));
        this.storage.setBankDependencies(this.dependencies());
        const selected = this.prefs.selectedBankIds;
        let inferred = "";
        if (!this.prefs.activeSubject && selected?.length) {
          for (const id of selected) {
            const entry = this.entries.get(id);
            if (!entry) continue;
            const name = subjectOfEntry(entry);
            if (inferred && inferred !== name) {
              inferred = ALL_SUBJECTS;
              break;
            }
            inferred = name;
          }
        }
        if (inferred) this.prefs.activeSubject = inferred;
        else this.tags = [];
        const scope = inferred ? null : this.subjectBankIds();
        if (scope?.length && selected && !scope.some((id) => selected.includes(id))) {
          if (this.currentSubject !== ALL_SUBJECTS) this.resetFilters(scope);
          else if (selected.length) this.resetFilters(null);
        }
      } finally {
        const migration = this.batchMigration;
        this.batchMigration = void 0;
        if (migration?.changed) this.persist(this.storage.saveStats(this.stats));
      }
      this.go("home");
      if (this.savedSession?.submittedAt !== void 0) await this.resume();
    }
    dependencies() {
      return [...this.entries.values()].filter((e) => e.source !== "import").map((entry) => ({
        bankId: entry.bankId,
        source: entry.source ?? (entry.chunkFile ? "manifest" : "catalog"),
        bankVersion: entry.bankVersion
      }));
    }
    liveContents() {
      return {
        stats: this.stats,
        prefs: this.prefs,
        attemptLog: this.log,
        sequentialCursors: this.cursors,
        activeSession: this.savedSession,
        extraBanks: [...this.banks.values()].filter((bank) => bank.source === "import")
      };
    }
    get subjects() {
      const groups = /* @__PURE__ */ new Map();
      for (const entry of this.entries.values()) {
        const name = subjectOfEntry(entry);
        let group = groups.get(name);
        if (!group) {
          group = { name, count: 0, bankIds: [], reserved: false };
          groups.set(name, group);
        }
        group.count += entry.totalCount;
        group.bankIds.push(entry.bankId);
      }
      for (const name of RESERVED_SUBJECTS) {
        if (!groups.has(name)) groups.set(name, { name, count: 0, bankIds: [], reserved: true });
      }
      return [...groups.values()];
    }
    get currentSubject() {
      const { activeSubject } = this.prefs;
      const subjects = this.subjects;
      if (activeSubject === ALL_SUBJECTS) {
        const first = subjects.find((s) => !s.reserved);
        return subjects.some((s) => !s.reserved && s !== first) ? ALL_SUBJECTS : first?.name ?? "";
      }
      return subjects.some((s) => s.name === activeSubject) ? activeSubject : subjects.find((s) => !s.reserved)?.name ?? "";
    }
    subjectBankIds(subject2 = this.currentSubject) {
      if (!subject2 || subject2 === ALL_SUBJECTS) return [...this.entries.keys()];
      return this.subjects.find((s) => s.name === subject2)?.bankIds ?? [];
    }
    setSubject(subject2) {
      if (subject2 === this.currentSubject) return;
      this.prefs.activeSubject = subject2;
      this.resetFilters(subject2 === ALL_SUBJECTS ? null : this.subjectBankIds(subject2));
      this.touchConfig();
      this.navGeneration++;
    }
    get selectedIds() {
      const subject2 = this.currentSubject;
      const ids = this.subjectBankIds(subject2);
      const selected = this.prefs.selectedBankIds;
      if (!selected || !ids.length) return ids;
      const matches2 = ids.filter((id) => selected.includes(id));
      return matches2.length || subject2 === ALL_SUBJECTS ? matches2 : ids;
    }
    resetFilters(ids) {
      this.prefs.selectedBankIds = ids;
      this.prefs.selectedScopedCats = ["all"];
      this.prefs.selectedOriginTypes = ["all"];
      this.tags = [];
    }
    touchConfig() {
      this.configRevision++;
    }
    clearSequentialCursors() {
      const keys = this.selectedIds.map((id) => cursorKey(id, this.config()));
      for (const key of keys) delete this.cursors[key];
      void this.persist(this.storage.saveSequentialCursors(this.cursors));
      this.refresh();
    }
    imported(bank) {
      const normalized = normalizeAndValidateBank(bank.rawObject ?? bank, bank.fileName, "import", bank.bankId);
      if (typeof bank.title === "string" && bank.title !== normalized.title) {
        normalized.title = bank.title;
        for (const q of normalized.questions) q.bankTitle = bank.title;
      }
      return normalized;
    }
    cache(bank, batch = this.batchMigration) {
      const old = this.banks.get(bank.bankId);
      if (old) for (const q of old.questions) this.questions.delete(keyOf(q));
      if (!this.entries.has(bank.bankId)) this.entries.set(bank.bankId, metadata(bank));
      this.banks.set(bank.bankId, bank);
      for (const q of bank.questions) this.questions.set(keyOf(q), q);
      const { stats, changed } = reconcileBankStats(bank, this.stats);
      if (changed) {
        this.stats = stats;
        this.statsRevision++;
        if (batch) batch.changed = true;
        else this.persist(this.storage.saveStats(stats));
      }
      return bank;
    }
    async loadChunk(entry, batch) {
      const { bankId, fileName, chunkFile } = entry;
      const token = Symbol(fileName);
      const generation = this.loadingGeneration;
      const expectation = {
        fileName,
        bankId,
        rawBankId: this.rawBankIds.get(bankId) ?? bankId,
        source: entry.source ?? "manifest",
        generation
      };
      this.expectations.set(token, expectation);
      try {
        await loadScript(`./banks/${chunkFile}`);
        if (generation !== this.loadingGeneration || this.entries.get(bankId) !== entry) {
          throw new Error(`题库清单已变化：${fileName}，请重新加载。`);
        }
        const raw = expectation.value;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`题库分片未注册或内容非法：${fileName}`);
        if ("bankId" in raw && typeof raw.bankId === "string" && raw.bankId && raw.bankId !== expectation.rawBankId) {
          throw new Error(`题库分片身份不匹配：${fileName}（期望 ${expectation.rawBankId}）`);
        }
        return this.cache(normalizeAndValidateBank(raw, fileName, expectation.source, bankId), batch);
      } finally {
        this.expectations.delete(token);
      }
    }
    async ensureBanksLoaded(bankIds) {
      const ids = [...new Set(bankIds)];
      const todo = [];
      for (const id of ids) {
        const cached = this.banks.get(id) ?? this.pending.get(id);
        if (cached) {
          todo.push(cached);
          continue;
        }
        const entry = this.entries.get(id);
        if (!entry) throw new Error(`缺少题库：${id}，请先导入。`);
      }
      const batch = { changed: false };
      for (const id of ids) {
        if (this.banks.has(id) || this.pending.has(id)) continue;
        const entry = this.entries.get(id);
        const loading = this.loadChunk(entry, batch).finally(() => {
          if (this.pending.get(id) === loading) this.pending.delete(id);
        });
        this.pending.set(id, loading);
        todo.push(loading);
      }
      try {
        return await Promise.all(todo);
      } finally {
        if (batch.changed) {
          this.persist(this.storage.saveStats(this.stats));
          this.updateHeader();
          if (this.view === "home" && !this.launching && !this.resuming) this.refresh();
        }
      }
    }
    async addBanks(banks) {
      const used = new Set(this.entries.keys());
      const prepared = [];
      for (const bank of banks) {
        const rawId = bank.bankId.startsWith("import:") ? bank.bankId.slice(7) : bank.bankId;
        const id = this.allocateId(rawId, used, "import:");
        if (id !== bank.bankId) {
          const collision = bank.bankId.startsWith("import:");
          bank.bankId = id;
          if (collision) bank.title = bank.title.includes(`(${id})`) ? bank.title : `${bank.baseTitle || bank.title} (${id})`;
          for (const q of bank.questions) {
            q.bankId = id;
            q.bankTitle = bank.title;
          }
        }
        bank.source = "import";
        prepared.push(bank);
      }
      const subject2 = this.currentSubject;
      const reserved = RESERVED_SUBJECTS.some((name) => name === subject2) && !this.subjectBankIds(subject2).length;
      const selectedBankIds = reserved ? [] : null;
      let inScope = false;
      for (const bank of prepared) {
        if (subject2 !== ALL_SUBJECTS && subjectOfEntry(bank) !== subject2) continue;
        inScope = true;
        if (!selectedBankIds) break;
        selectedBankIds.push(bank.bankId);
      }
      const nextPrefs = inScope ? {
        ...this.prefs,
        selectedBankIds,
        selectedScopedCats: ["all"],
        selectedOriginTypes: ["all"]
      } : this.prefs;
      await this.storage.saveExtraBanks(prepared, nextPrefs);
      if (inScope) {
        this.prefs = nextPrefs;
        this.tags = [];
      }
      this.batchMigration = { changed: false };
      try {
        for (const bank of prepared) this.cache(bank);
      } finally {
        const migration = this.batchMigration;
        this.batchMigration = void 0;
        if (migration?.changed) this.persist(this.storage.saveStats(this.stats));
      }
      this.storage.setBankDependencies(this.dependencies());
      this.go("home");
    }
    async restore(data2, mode = "replace") {
      const result = await this.storage.importBackup(data2, { mode });
      if (!result.ok) throw new Error(result.error);
      await this.readStorage();
      const missing = result.missingBankDependencies.length ? `；缺少 ${result.missingBankDependencies.length} 套依赖题库：${result.missingBankDependencies.map((d) => d.bankId).join("、")}` : "";
      toast(`已恢复 ${result.restoredStats} 条记录、${result.restoredAttempts} 次作答${missing}`);
    }
    async resetStats() {
      await this.storage.resetProgress();
      this.stats = /* @__PURE__ */ Object.create(null);
      this.cursors = /* @__PURE__ */ Object.create(null);
      this.log = [];
      this.statsRevision++;
      this.discardMemory();
      this.updateHeader();
      this.go("home");
    }
    persist(operation) {
      return operation.then(() => true, (error) => {
        toast(String(error));
        return false;
      });
    }
    savePrefs() {
      this.updateHeader();
      return this.persist(this.storage.savePrefs(this.prefs));
    }
    go(view) {
      this.navGeneration++;
      this.view = view;
      this.refresh();
      window.scrollTo(0, 0);
    }
    openBrowse(initialLevel = "") {
      this.browseInitialLevel = initialLevel;
      this.go("browse");
    }
    config() {
      const p = this.prefs;
      const isRandom = p.studyMode === "random";
      const bankIds = this.selectedIds;
      const proofMode = p.proofMode === "only_proof" && bankIds.every((id) => !this.entries.get(id).proofCount) ? "no_proof" : p.proofMode;
      return {
        mode: p.studyMode,
        bankIds,
        selectedScopedCats: p.selectedScopedCats,
        originTypes: p.selectedOriginTypes,
        tags: this.tags,
        tier: p.studyMode === "exam" ? p.examTier : p.selectedTier,
        smartWeight: p.smartWeight,
        shuffleOptions: p.shuffleOptions,
        proofMode,
        skipMastered: isRandom ? p.randomSkipMastered : p.sequentialSkipMastered,
        onlyUnseen: isRandom ? p.randomOnlyUnseen : p.sequentialOnlyUnseen,
        durationMinutes: p.examDurationMinutes,
        examTier: p.examTier
      };
    }
    drill(pool, title, mode = "random", tier2 = "all") {
      return this.start({ ...this.config(), mode, title, tier: tier2, bankIds: [...new Set(pool.map((q) => q.bankId))] }, pool);
    }
    async start(config = this.config(), direct) {
      if (this.launching) return;
      this.launching = true;
      const nav2 = this.navGeneration;
      const view = this.view;
      const revision = this.configRevision;
      const stale = () => nav2 !== this.navGeneration || view !== this.view || direct === void 0 && revision !== this.configRevision;
      try {
        const banks = await this.ensureBanksLoaded(config.bankIds);
        if (stale()) return;
        const pool = direct ?? candidates(banks, config, this.stats, this.cursors);
        if (!pool.length) return toast("当前范围没有可练习的题目，请调整筛选。");
        if (this.savedSession) {
          const saved = this.savedSession;
          const bye = saved.submittedAt !== void 0 ? "已交卷的考试必须先完成自评结算，不能直接开始新一轮。" : "将替换未完成的答题进度，已结算的学习记录会保留。";
          if (!await confirmDialog("开始新一轮？", bye)) return;
          if (stale() || this.savedSession !== saved) return;
        }
        const now = Date.now();
        if (!direct && config.mode === "sequential" && pool[0].orderIndex < (this.cursors[cursorKey(pool[0].bankId, config)] ?? 0)) {
          for (const id of config.bankIds) delete this.cursors[cursorKey(id, config)];
          await this.persist(this.storage.saveSequentialCursors(this.cursors));
        }
        this.session = {
          id: String(now),
          mode: config.mode,
          title: config.title ?? modeNames[config.mode],
          config,
          createdAt: now,
          updatedAt: now,
          finished: false,
          currentIndex: 0,
          flaggedKeys: [],
          examDurationMinutes: config.mode === "exam" ? config.durationMinutes : void 0,
          poolKeys: direct?.map(keyOf),
          items: draw(pool, config, this.stats).map((q) => newItem(q, config.shuffleOptions))
        };
        await this.saveSession();
        this.go("quiz");
      } finally {
        this.launching = false;
      }
    }
    question(key) {
      const q = this.questions.get(key);
      if (!q) throw new Error(`题库已变更，找不到题目 ${parseQuestionKey(key)?.questionId ?? key}`);
      return q;
    }
    repeat(s) {
      return this.start(s.config, s.poolKeys?.map((key) => this.question(key)));
    }
    async resume() {
      const saved = this.savedSession;
      if (!saved) return;
      const nav2 = this.navGeneration;
      const view = this.view;
      this.resuming = true;
      try {
        await this.ensureBanksLoaded(saved.config.bankIds);
        if (nav2 !== this.navGeneration || this.view !== view || this.savedSession !== saved) return;
        let incompatible = "";
        const items = [];
        for (const savedItem of saved.items) {
          const question = this.questions.get(savedItem.key);
          if (!question) {
            incompatible = `缺少题目 ${savedItem.questionId}`;
            break;
          }
          const fingerprint = computeFingerprint(question);
          if (savedItem.fingerprint && savedItem.fingerprint !== fingerprint) {
            incompatible = `${savedItem.questionId} 的内容已更新`;
            break;
          }
          let mapped = savedItem.displayOptions;
          if (question.kind === "choice") {
            if (!mapped.length) mapped = displayOptions(question, false);
            const current = new Map(question.options.map((o) => [o.id, o.text]));
            if (mapped.some((o) => !current.has(o.origId) || current.get(o.origId) !== o.text) || savedItem.selectedOrigIds.some((id) => !current.has(id))) {
              incompatible = `${savedItem.questionId} 的选项与存档不匹配`;
              break;
            }
          } else if (mapped.length) {
            incompatible = `${savedItem.questionId} 的题型已变化`;
            break;
          }
          items.push({ ...newItem(question, false), ...savedItem, question, displayOptions: mapped });
        }
        if (incompatible) {
          toast(`无法继续本轮：${incompatible}。请放弃本轮后重新开始。`);
          return;
        }
        this.session = { ...saved, version: 2, items };
        if (this.session.mode === "exam" && this.session.submittedAt === void 0) {
          if (Date.now() >= deadlineOf(this.session)) {
            await this.submitExam();
            return;
          }
          this.go("quiz");
          return;
        }
        if (this.session.mode === "exam" && this.session.submittedAt !== void 0) {
          const verifying = this.session.items.findIndex((it) => it.status === "verifying");
          if (verifying >= 0) {
            this.session.currentIndex = verifying;
            this.go("quiz");
            return;
          }
          await this.finish();
          return;
        }
        this.go("quiz");
      } finally {
        this.resuming = false;
      }
    }
    discardMemory() {
      this.session = null;
      this.savedSession = null;
    }
    async discard() {
      const saved = this.savedSession;
      if (saved?.submittedAt !== void 0) {
        await this.forfeit();
        return;
      }
      const ok = await this.persist(this.storage.saveActiveSession(null));
      if (ok) this.discardMemory();
    }
    async forfeit() {
      const saved = this.savedSession;
      if (!saved) return;
      if (saved.mode !== "exam" || saved.submittedAt === void 0) {
        await this.discard();
        return;
      }
      await this.ensureBanksLoaded(saved.config.bankIds);
      if (this.savedSession !== saved) return;
      if (!this.session || this.session.id !== saved.id) {
        const items = saved.items.map((it) => {
          const question = this.question(it.key);
          return { ...newItem(question, false), ...it, question };
        });
        this.session = { ...saved, version: 2, items };
      }
      const s = this.session;
      for (const item of s.items) {
        if (item.status === "verifying") item.status = "dont_know";
      }
      await this.finish();
    }
    saveSession() {
      if (!this.session || this.session.finished) return Promise.resolve(true);
      this.savedSession = snapshot(this.session);
      return this.persist(this.storage.saveActiveSession(this.savedSession));
    }
    goTo(index, persist = true) {
      const s = this.session;
      if (!s || index < 0 || index >= s.items.length) return;
      s.currentIndex = index;
      if (!s.finished && persist) void this.saveSession();
      this.refresh();
      window.scrollTo(0, 0);
    }
    record(q) {
      var _a;
      const key = keyOf(q);
      const fingerprint = computeFingerprint(q);
      const record2 = (_a = this.stats)[key] ?? (_a[key] = createQuestionRecord({ fingerprint }));
      if (!record2.fingerprint) record2.fingerprint = fingerprint;
      return record2;
    }
    note(q, text) {
      this.record(q).note = text;
      void this.persist(this.storage.saveStats(this.stats));
    }
    offerUndo(message, changes) {
      toast(message, () => {
        let restored = 0;
        for (const { key, record: record2, previous, sessionId } of changes) {
          if (this.stats[key] !== record2 || record2.inWrongBook) continue;
          restored++;
          if (!sessionId) record2.manualMastered = previous.manualMastered;
          const { inWrongBook, wrongReason, addedAt, wrongStreak, wbRightStreak, graduatedCount } = previous;
          Object.assign(record2, { inWrongBook, wrongReason, addedAt, wrongStreak, wbRightStreak, graduatedCount });
          const active = this.session;
          if (active && active.id === sessionId) {
            const item = active.items.find((entry) => keyOf(entry.question) === key);
            if (item) item.graduatedThisTurn = false;
          }
        }
        if (restored === 0) return;
        void this.persist(this.storage.saveStats(this.stats));
        if (this.session && !this.session.finished) void this.saveSession();
        this.refresh();
      });
    }
    addWrong(q) {
      const record2 = this.record(q);
      this.stats[keyOf(q)] = { ...record2, manualMastered: false, inWrongBook: true, wrongReason: "manual", addedAt: Date.now(), wbRightStreak: 0 };
      void this.persist(this.storage.saveStats(this.stats));
      this.updateHeader();
    }
    toggleFavorite(q) {
      const record2 = this.record(q);
      const next = !record2.isFavorite;
      record2.isFavorite = next;
      record2.favoritedAt = next ? Date.now() : 0;
      void this.persist(this.storage.saveStats(this.stats));
      this.updateHeader();
      return next;
    }
    toggleMastered(q) {
      const key = keyOf(q);
      const previous = this.record(q);
      const wasMastered = getMasteryStatus(previous, Date.now()) === "mastered";
      const next = previous.inWrongBook ? withoutWrongBook(previous) : { ...previous };
      next.manualMastered = !wasMastered;
      if (wasMastered && next.rightStreak >= 3) next.rightStreak = 0;
      this.stats[key] = next;
      this.statsRevision++;
      void this.persist(this.storage.saveStats(this.stats));
      this.updateHeader();
      if (previous.inWrongBook) this.offerUndo("已标为已掌握并移出错题本", [{ previous, record: next, key }]);
      return !wasMastered;
    }
    removeWrong(keys, undo = true) {
      const changes = [];
      for (const key of keys) {
        const previous = this.stats[key];
        if (!previous?.inWrongBook) continue;
        const record2 = withoutWrongBook(previous);
        this.stats[key] = record2;
        if (undo) changes.push({ previous, record: record2, key });
      }
      void this.persist(this.storage.saveStats(this.stats));
      this.updateHeader();
      if (changes.length) this.offerUndo("已移出错题本", changes);
    }
    attempt(s, item, outcome, graduates) {
      if (item.countedInStats) return null;
      const q = item.question;
      const key = keyOf(q);
      const ts = Date.now();
      const result = applyAttempt(this.record(q), outcome, ts);
      const { record: record2, previous, graduatedThisTurn, autoAddedThisTurn } = result;
      record2.fingerprint = computeFingerprint(q);
      this.stats[key] = record2;
      Object.assign(item, {
        status: outcome,
        countedInStats: true,
        graduatedThisTurn,
        autoAddedThisTurn,
        streakAfterJudge: record2.wrongStreak
      });
      const entry = {
        attemptId: `${s.id}:${key}`,
        ts,
        key,
        bankId: q.bankId,
        category: q.category,
        tags: q.tags,
        outcome,
        fingerprint: record2.fingerprint
      };
      this.log.push(entry);
      if (this.log.length > MAX_ATTEMPT_LOG) this.log.splice(0, this.log.length - MAX_ATTEMPT_LOG);
      if (graduates && graduatedThisTurn) graduates.push({ key, record: record2, previous, sessionId: s.id });
      return entry;
    }
    answer(item, outcome) {
      const s = this.session;
      if (!s || s.mode === "exam") return;
      const graduates = [];
      const attempt = this.attempt(s, item, outcome, graduates);
      if (!attempt) return;
      const cursors = /* @__PURE__ */ Object.create(null);
      if (s.mode === "sequential" && !s.poolKeys) {
        for (const entry of s.items) {
          if (!entry.countedInStats) break;
          const key = cursorKey(entry.question.bankId, s.config);
          this.cursors[key] = entry.question.orderIndex + 1;
          cursors[key] = this.cursors[key];
        }
      }
      this.savedSession = snapshot(s);
      void this.persist(this.storage.commitAnswer({ attempt, activeSession: this.savedSession, sequentialCursors: cursors }));
      this.updateHeader();
      if (graduates.length) this.offerUndo("连续答对 2 次，已从错题本毕业", graduates);
      else if (item.autoAddedThisTurn) toast("已自动加入错题本");
    }
    async submitExam() {
      const s = this.session;
      if (!s || s.mode !== "exam" || s.finished || s.submittedAt !== void 0) return;
      const now = Date.now();
      s.submittedAt = Math.min(now, deadlineOf(s));
      for (const item of s.items) {
        if (item.question.kind === "choice") item.status = judgeChoiceQuestion(item.question, item.selectedOrigIds).outcome;
        else if (item.proofFirstPick === "know") item.status = "verifying";
      }
      const verifying = s.items.findIndex((item) => item.status === "verifying");
      if (verifying >= 0) {
        s.currentIndex = verifying;
        await this.saveSession();
        this.go("quiz");
        return;
      }
      await this.finish();
    }
    verifyProof(item, correct) {
      if (item.question.kind !== "proof") return;
      const s = this.session;
      if (!s) return;
      if (s.mode === "exam") {
        if (s.submittedAt === void 0) return;
        item.status = judgeProofQuestion(item.question, correct).outcome;
        const verifying = s.items.findIndex((entry) => entry.status === "verifying");
        if (verifying >= 0) {
          s.currentIndex = verifying;
          void this.saveSession();
          this.go("quiz");
        } else void this.finish();
        return;
      }
      this.answer(item, judgeProofQuestion(item.question, correct).outcome);
    }
    async finish() {
      const s = this.session;
      if (!s) return;
      if (s.finished) {
        if (s.mode !== "exam" || !this.savedSession || this.pendingSettlement?.sessionId !== s.id) return;
        const retried = await this.persist(this.storage.commitExamSettlement({
          attempts: this.pendingSettlement.attempts,
          activeSession: null
        }));
        if (retried) {
          this.savedSession = null;
          this.pendingSettlement = void 0;
        }
        this.go("summary");
        return;
      }
      const graduates = [];
      let checkpointCleared = false;
      if (s.mode === "exam") {
        if (s.submittedAt === void 0) {
          await this.submitExam();
          return;
        }
        const attempts = [];
        for (const item of s.items) {
          const status = item.status;
          const result = this.attempt(s, item, status === "right" || status === "wrong" ? status : "dont_know", graduates);
          if (result) attempts.push(result);
          if (status === "unanswered") item.status = "unanswered";
        }
        s.finished = true;
        s.updatedAt = s.submittedAt;
        this.pendingSettlement = { sessionId: s.id, attempts };
        checkpointCleared = await this.persist(this.storage.commitExamSettlement({ attempts, activeSession: null }));
        if (checkpointCleared) this.pendingSettlement = void 0;
      } else {
        s.finished = true;
        s.updatedAt = Date.now();
        checkpointCleared = await this.persist(this.storage.saveActiveSession(null));
      }
      if (checkpointCleared) this.savedSession = null;
      this.statsRevision++;
      this.go("summary");
      if (graduates.length) this.offerUndo(`${graduates.length} 题已从错题本毕业`, graduates);
    }
    async exportBackup() {
      const backup = await this.storage.exportBackup(this.liveContents());
      await this.persist(this.storage.recordBackup());
      return backup;
    }
    /** 本地硬盘服务降级后点击「重试连接」：仅在磁盘版本未变时把当前内存进度重新落盘。 */
    async retryLocalStorage() {
      const result = await this.storage.retryLocalServer();
      if (!result.ok) {
        this.updateHeader();
        return false;
      }
      if (!this.storage.hasUnsyncedWrites) {
        toast("已重新连接本地硬盘");
        this.updateHeader();
        return true;
      }
      const ok = await this.persist(this.storage.syncSnapshot(this.liveContents()));
      if (ok) toast("已重新连接本地硬盘并同步当前进度");
      this.updateHeader();
      return ok;
    }
    async exportRawArchive() {
      return this.storage.exportRaw();
    }
    health() {
      return this.storage.health;
    }
  };

  // src/ui/subjects.ts
  function subjectChoices(app2) {
    const subjects = app2.subjects;
    const choices3 = subjects.map(({ name, reserved }) => ({
      name,
      reserved,
      label: `${name === "大学化学" ? "🧪" : "📘"} ${name}`
    }));
    if (subjects.filter((s) => !s.reserved).length >= 2) {
      choices3.push({ name: ALL_SUBJECTS, reserved: false, label: "🌐 全部学科" });
    }
    return choices3;
  }
  function switchSubject(app2, name) {
    app2.setSubject(name);
    void app2.savePrefs();
    app2.refresh();
  }
  function emptySubject(app2) {
    const chemistry = app2.currentSubject === "大学化学";
    const first = app2.subjects.find((s) => !s.reserved);
    const actions = row(button(chemistry ? "+ 导入大学化学题库" : "+ 导入题库", () => dataModal(app2), "primary"));
    if (first) actions.append(button(`${app2.view === "home" ? "返回" : "切换到"}${first.name}`, () => switchSubject(app2, first.name)));
    const heading = row(el("h2", "", chemistry ? "🧪 大学化学" : "尚无题库"));
    if (chemistry) heading.append(el("span", "pill", "已预留学科"));
    return el(
      "section",
      "panel setup stack empty-subject",
      heading,
      muted(chemistry ? "这里是独立的化学工作区，支持离线渲染 \\ce{...} 化学方程式。将学科为「大学化学」的 JSON 题库放入 banks/大学化学/ 并重新构建，或直接导入 JSON 即可开始练习。" : "导入 JSON 题库后即可开始学习。"),
      actions
    );
  }

  // src/domain/analytics.ts
  var ACTIVITY_WINDOW_DAYS = 14;
  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }
  function toLocalDateStr(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  function addLocalDays(ts, days) {
    const d = new Date(ts);
    d.setDate(d.getDate() + days);
    return d.getTime();
  }
  function clamp01(n) {
    if (!Number.isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }
  function pickRecord(stats, key) {
    if (!stats) return void 0;
    const rec = stats[key];
    return rec && typeof rec === "object" ? rec : void 0;
  }
  function computeChapterMastery(questions, stats) {
    const groups = /* @__PURE__ */ new Map();
    for (const q of questions) {
      if (!q) continue;
      const bankId = String(q.bankId ?? "");
      const category = String(q.category ?? "");
      const scopedKey = makeQuestionKey(bankId, category);
      let g = groups.get(scopedKey);
      if (!g) {
        g = {
          bankId,
          category,
          total: 0,
          attempted: 0,
          correct: 0,
          wrong: 0,
          attempts: 0,
          wrongStreak: 0,
          wrongBookCount: 0
        };
        groups.set(scopedKey, g);
      }
      g.total += 1;
      const rec = pickRecord(stats, makeQuestionKey(bankId, String(q.id)));
      if (!rec || !(rec.attempts > 0)) continue;
      g.attempted += 1;
      g.correct += rec.rightCount ?? 0;
      g.wrong += rec.totalWrong ?? 0;
      g.attempts += rec.attempts;
      g.wrongStreak += rec.wrongStreak ?? 0;
      if (rec.inWrongBook) g.wrongBookCount += 1;
    }
    const result = [];
    groups.forEach((g, scopedKey) => {
      const decided = g.correct + g.wrong;
      const accuracy = decided > 0 ? g.correct / decided : 0;
      const consistency = g.attempts > 0 ? Math.max(0, 1 - g.wrongStreak / g.attempts) : 0;
      const hitRate = g.attempts > 0 ? Math.min(1, g.correct / g.attempts) : 0;
      const mastery = g.attempts > 0 ? clamp01(0.5 * consistency + 0.5 * hitRate) : 0;
      result.push({
        scopedKey,
        bankId: g.bankId,
        category: g.category,
        total: g.total,
        attempted: g.attempted,
        correct: g.correct,
        wrong: g.wrong,
        accuracy,
        mastery,
        wrongBookCount: g.wrongBookCount
      });
    });
    result.sort((a, b) => {
      if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
      if (a.attempted !== b.attempted) return a.attempted - b.attempted;
      return a.category.localeCompare(b.category, "zh-CN");
    });
    return result;
  }
  function computeWeakestTags(questions, stats, minAttempts = 1) {
    const tags = /* @__PURE__ */ new Map();
    const threshold = Number.isFinite(minAttempts) ? minAttempts : 1;
    for (const q of questions) {
      if (!q) continue;
      const list = Array.isArray(q.tags) ? q.tags : [];
      const unique = /* @__PURE__ */ new Set();
      for (const t of list) {
        if (typeof t === "string" && t) unique.add(t);
      }
      if (unique.size === 0) continue;
      const rec = pickRecord(stats, makeQuestionKey(String(q.bankId ?? ""), String(q.id)));
      if (!rec) continue;
      for (const tag of unique) {
        let agg = tags.get(tag);
        if (!agg) {
          agg = { attempts: 0, correct: 0, wrong: 0 };
          tags.set(tag, agg);
        }
        agg.attempts += rec.attempts ?? 0;
        agg.correct += rec.rightCount ?? 0;
        agg.wrong += rec.totalWrong ?? 0;
      }
    }
    const result = [];
    tags.forEach((agg, tag) => {
      if (agg.attempts < threshold) return;
      const decided = agg.correct + agg.wrong;
      const errorRate = decided > 0 ? agg.wrong / decided : 0;
      result.push({
        tag,
        attempts: agg.attempts,
        correct: agg.correct,
        wrong: agg.wrong,
        errorRate,
        accuracy: 1 - errorRate
      });
    });
    result.sort((a, b) => {
      if (a.errorRate !== b.errorRate) return b.errorRate - a.errorRate;
      if (a.attempts !== b.attempts) return b.attempts - a.attempts;
      return a.tag.localeCompare(b.tag, "zh-CN");
    });
    return result;
  }
  function computeTodayStats(attemptLog, nowMs, goal) {
    const today = toLocalDateStr(nowMs);
    let count2 = 0;
    let right = 0;
    for (const e of attemptLog) {
      if (!e || !Number.isFinite(e.ts)) continue;
      if (toLocalDateStr(e.ts) !== today) continue;
      count2 += 1;
      if (e.outcome === "right") right += 1;
    }
    const wrong = count2 - right;
    const accuracy = count2 > 0 ? right / count2 : 0;
    const safeGoal = Number.isFinite(goal) && goal > 0 ? goal : 0;
    const goalPercent = safeGoal > 0 ? Math.min(100, Math.round(count2 / safeGoal * 100)) : 0;
    const goalReached = safeGoal > 0 && count2 >= safeGoal;
    return {
      date: today,
      count: count2,
      right,
      wrong,
      accuracy,
      goal: Number.isFinite(goal) ? goal : 0,
      goalPercent,
      goalReached
    };
  }
  function computeStudyStreak(attemptLog, nowMs) {
    const days = /* @__PURE__ */ new Set();
    for (const e of attemptLog) {
      if (!e || !Number.isFinite(e.ts)) continue;
      const d = toLocalDateStr(e.ts);
      if (d) days.add(d);
    }
    if (days.size === 0) return 0;
    const today = toLocalDateStr(nowMs);
    let cursor;
    if (days.has(today)) {
      cursor = nowMs;
    } else {
      const yesterday = toLocalDateStr(addLocalDays(nowMs, -1));
      if (!days.has(yesterday)) return 0;
      cursor = addLocalDays(nowMs, -1);
    }
    let streak = 0;
    let cur = cursor;
    for (let i = 0; i < 400; i++) {
      if (!days.has(toLocalDateStr(cur))) break;
      streak += 1;
      cur = addLocalDays(cur, -1);
    }
    return streak;
  }
  function computeLast14DaysActivity(attemptLog, nowMs) {
    const buckets = /* @__PURE__ */ new Map();
    for (const e of attemptLog) {
      if (!e || !Number.isFinite(e.ts)) continue;
      const d = toLocalDateStr(e.ts);
      if (!d) continue;
      let b = buckets.get(d);
      if (!b) {
        b = { count: 0, right: 0 };
        buckets.set(d, b);
      }
      b.count += 1;
      if (e.outcome === "right") b.right += 1;
    }
    const days = [];
    for (let i = ACTIVITY_WINDOW_DAYS - 1; i >= 0; i--) {
      const ts = addLocalDays(nowMs, -i);
      const date = toLocalDateStr(ts);
      const b = buckets.get(date);
      const count2 = b ? b.count : 0;
      const right = b ? b.right : 0;
      days.push({
        date,
        label: date.slice(5),
        count: count2,
        right,
        wrong: count2 - right
      });
    }
    return days;
  }

  // src/ui/home-view.ts
  var modes2 = [
    ["random", "🎲", "智能加权，及时反馈"],
    ["sequential", "📖", "按原卷顺序接着练"],
    ["exam", "📝", "限时作答，交卷评分"]
  ];
  var proofModes2 = [["no_proof", "不含证明题"], ["only_proof", "专练证明题"], ["mixed", "全题型混合"]];
  var advancedFiltersOpen = false;
  var activityOpen = false;
  var diagTab = "chapters";
  function activity(app2, now, scope, overview2) {
    const { prefs } = app2;
    const log = app2.log.filter((a) => scope.has(a.bankId));
    const today = computeTodayStats(log, now, prefs.dailyGoal);
    const days = computeLast14DaysActivity(log, now);
    const max = Math.max(1, ...days.map((d) => d.count));
    const bars = el("div", "activity");
    for (const day of days) {
      const fill = el("i");
      fill.style.height = percent(day.count / max);
      const bar = el("div", "day", el("div", "track", fill), day.date === today.date ? "今" : day.label.slice(3));
      bar.title = `${day.date} · 练习 ${day.count} 题，答对 ${day.right} 题`;
      bar.setAttribute("aria-label", bar.title);
      bars.append(bar);
    }
    const goal = el("input");
    goal.type = "number";
    goal.min = "1";
    goal.max = "9999";
    goal.value = String(prefs.dailyGoal);
    goal.setAttribute("aria-label", "每日目标");
    goal.onchange = () => {
      if (goal.value && goal.checkValidity()) {
        prefs.dailyGoal = goal.valueAsNumber;
        void app2.savePrefs();
        app2.refresh();
      } else goal.value = String(prefs.dailyGoal);
    };
    const ring = el("div", "ring", el("strong", "", `${today.goalPercent}%`));
    ring.style.setProperty("--filled", `${today.goalPercent}%`);
    const goalInfo = el(
      "div",
      "goal",
      row(el("strong", "", String(today.count)), muted("/"), goal, muted("题")),
      muted(`今日正确率 ${today.count ? percent(today.accuracy) : "—"}`)
    );
    if (today.count) goalInfo.append(button("查看今日题目 →", () => app2.openBrowse("today"), "link"));
    const chart = el("details", "activity-chart-toggle", el("summary", "", "📊 近 14 天练习量"), bars);
    chart.open = activityOpen;
    chart.ontoggle = () => {
      activityOpen = chart.open;
    };
    return el(
      "section",
      "panel activity-panel stack",
      el("div", "between", el("h2", "", "今日学习"), el("span", "pill", `连续 ${computeStudyStreak(log, now)} 天`)),
      row(ring, goalInfo),
      overview2,
      chart
    );
  }
  function overview(app2, entries, now) {
    const selected = new Set(entries.map((e) => e.bankId));
    const total = entries.reduce((n, e) => n + e.totalCount, 0);
    const values = { unseen: total, learning: 0, mastered: 0, shaky: 0, wrongbook: 0 };
    const labels2 = { mastered: "已掌握", learning: "学习中", wrongbook: "错题本", shaky: "易错", unseen: "未做" };
    let due = 0;
    let done = 0;
    let favorites = 0;
    const dueBanks = /* @__PURE__ */ new Set();
    const studied = /* @__PURE__ */ new Set();
    for (const key in app2.stats) {
      const rec = app2.stats[key];
      if (isOrphanKey(key)) continue;
      const id = parseQuestionKey(key)?.bankId;
      if (!id || !selected.has(id)) continue;
      if (rec.isFavorite) favorites++;
      if (rec.attempts > 0) {
        done++;
        studied.add(id);
      }
      if (isDueForReview(rec, now)) {
        due++;
        dueBanks.add(id);
      }
      const level = getMasteryStatus(rec, 0);
      if (level !== "unseen" && level !== "due") {
        values.unseen--;
        values[level]++;
      }
    }
    done = Math.min(total, done);
    values.unseen = Math.max(0, values.unseen);
    const bar = el("div", "mastery");
    const legend = el("div", "legend");
    legend.append(row(el("i", "done"), "已做", el("strong", "", String(done))));
    for (const key of Object.keys(labels2)) {
      const segment = el("i", key);
      segment.style.flexGrow = String(values[key]);
      bar.append(segment);
      legend.append(row(el("i", key), labels2[key], el("strong", "", String(values[key]))));
    }
    const review = button("开始复习", async () => {
      const banks = await app2.ensureBanksLoaded([...dueBanks]);
      if (review.isConnected && app2.view === "home") await app2.drill(banks.flatMap((b) => b.questions.filter((q) => isDueForReview(app2.stats[keyOf(q)], Date.now()))), "今日到期复习");
    }, "primary", !due);
    const card = el(
      "div",
      "overview",
      bar,
      legend,
      el("div", "between due", el("strong", "", `🔔 今日待复习 · ${due} 题`), review),
      el(
        "div",
        "between due favorite",
        el("strong", "", `⭐ 收藏夹 · ${favorites} 题`),
        button("查看收藏 →", () => app2.openBrowse("favorite"), "", !favorites)
      )
    );
    return { done, total, studied, panel: activity(app2, now, selected, card) };
  }
  async function diagnostics(app2, node, entries, studied) {
    const ids = entries.map((e) => e.bankId);
    const banks = await app2.ensureBanksLoaded(ids.filter((id) => studied.has(id)));
    if (!node.isConnected) return;
    const questions = banks.flatMap((b) => b.questions);
    const tabs = el("div", "segmented");
    const list = el("div", "diagnostics");
    const more = row();
    node.replaceChildren(el("div", "between", el("h2", "", "薄弱点诊断"), tabs), list, more);
    function chapters() {
      const stats = new Map(computeChapterMastery(questions, app2.stats).map((c) => [c.scopedKey, c]));
      return entries.flatMap((e) => e.categories.map(({ name }) => {
        const c = stats.get(makeQuestionKey(e.bankId, name));
        return {
          name: ids.length > 1 ? `${e.title} · ${name}` : name,
          category: name,
          bankId: e.bankId,
          rate: c?.mastery ?? 0,
          attempted: !!c?.attempted
        };
      })).sort((a, b) => Number(b.attempted) - Number(a.attempted) || a.rate - b.rate);
    }
    function show(tab) {
      diagTab = tab;
      tabs.replaceChildren(
        chip("章节掌握度", tab === "chapters", () => show("chapters")),
        chip("易错考点", tab === "tags", () => show("tags"))
      );
      const items = tab === "chapters" ? chapters() : computeWeakestTags(questions, app2.stats).map((t) => ({ name: t.tag, rate: t.errorRate }));
      function draw2(expanded) {
        list.replaceChildren();
        more.replaceChildren();
        if (!entries.length) list.append(muted(`导入「${app2.currentSubject}」题库并开始作答后，将在这里展示薄弱章节与考点。`));
        else if (!items.length) list.append(muted("作答后将在这里展示薄弱项。"));
        for (const item of expanded ? items : items.slice(0, 5)) {
          const target = button("专项突破", async () => {
            const loaded = await app2.ensureBanksLoaded(item.bankId ? [item.bankId] : ids);
            if (!target.isConnected || app2.view !== "home") return;
            const pool = loaded.flatMap((b) => b.questions.filter((q) => item.bankId ? q.category === item.category : q.tags.includes(item.name)));
            await app2.drill(pool, item.name, "random", app2.prefs.selectedTier);
          }, "link");
          const label = el("strong", "", item.name);
          label.title = item.name;
          list.append(el("div", "weak", row(label, muted(percent(item.rate)), target), progress(item.rate)));
        }
        if (items.length > 5) more.append(button(expanded ? "收起" : `展开全部 (${items.length})`, () => draw2(!expanded), "link"));
      }
      draw2(false);
    }
    show(diagTab);
  }
  function multi(values, value) {
    return values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
  }
  function filters(app2, entries, update) {
    const p = app2.prefs;
    const filters2 = el("div", "stack");
    const redraw = () => {
      update();
      filters2.replaceChildren(filtersView());
    };
    function filtersView() {
      const proof = row(...proofModes2.map(([id, label]) => chip(label, p.proofMode === id, () => {
        p.proofMode = id;
        p.selectedOriginTypes = ["all"];
        redraw();
      })));
      const group = (title, choices3, key) => {
        const change = (value) => {
          const next = value === "all" ? [] : multi(p[key].filter((v) => v !== "all"), value);
          p[key] = next.length ? next : ["all"];
          redraw();
        };
        return el("div", "filter-group", el("h3", "", title), row(...[["all", "全部"], ...choices3].map(([id, label]) => chip(label, p[key].includes(id), () => change(id)))));
      };
      const categories = entries.flatMap((e) => e.categories.map((c) => [
        makeQuestionKey(e.bankId, c.name),
        `${entries.length > 1 ? `${e.title} · ` : ""}${c.name}`
      ]));
      const proofMode = app2.config().proofMode;
      const origins = [...new Set(entries.flatMap((e) => e.originTypes.map((o) => o.name)))].filter((o) => proofMode === "mixed" || proofMode === "only_proof" === (o === "证明题"));
      const names = [...new Set(entries.flatMap((e) => e.tags.map((t) => t.name)))];
      const chips = el("div", "row tags");
      const all = chip("全部", !app2.tags.length, () => {
        app2.tags = [];
        for (const node of tags) node.setAttribute("aria-pressed", "false");
        all.setAttribute("aria-pressed", "true");
        update();
      });
      const tags = names.map((tag) => {
        const node = chip(tag, app2.tags.includes(tag), () => {
          app2.tags = multi(app2.tags, tag);
          node.setAttribute("aria-pressed", String(app2.tags.includes(tag)));
          all.setAttribute("aria-pressed", String(!app2.tags.length));
          update();
        });
        return node;
      });
      const renderTags = (term = "") => {
        chips.replaceChildren(all, ...tags.filter((_, i) => names[i].toLowerCase().includes(term)));
      };
      renderTags();
      const section = el("div", "stack");
      if (entries.some((e) => e.proofCount)) section.append(el("div", "filter-group", el("h3", "", "题型范围"), proof));
      section.append(group("章节", categories, "selectedScopedCats"));
      if (names.length) section.append(el(
        "div",
        "filter-group",
        el("h3", "", "考点标签"),
        el("div", "tag-filter", ...names.length > 12 ? [search("查找考点", 120, renderTags)] : [], chips)
      ));
      if (origins.length) section.append(group("原卷题型", origins.map((o) => [o, o]), "selectedOriginTypes"));
      return section;
    }
    filters2.append(filtersView());
    return filters2;
  }
  async function launchControls(app2, entries, box, epoch) {
    const c = app2.config();
    const p = app2.prefs;
    const isExam = c.mode === "exam";
    const field = isExam ? "examTier" : "selectedTier";
    const controls = el("div", "stack");
    box.replaceChildren(controls);
    let total = entries.reduce((sum, e) => sum + (c.proofMode === "mixed" ? e.totalCount : c.proofMode === "only_proof" ? e.proofCount : e.choiceCount), 0);
    if (c.tags.length || !c.selectedScopedCats.includes("all") || !c.originTypes.includes("all") || c.mode === "sequential" || c.mode === "random" && (c.onlyUnseen || c.skipMastered)) {
      try {
        const banks = await app2.ensureBanksLoaded(c.bankIds);
        if (!controls.isConnected || epoch !== launchEpoch || app2.view !== "home") return;
        total = candidates(banks, c, app2.stats, app2.cursors).length;
      } catch (error) {
        if (controls.isConnected && epoch === launchEpoch) {
          controls.append(muted(String(error)), button("重新载入", () => launchControls(app2, entries, box, ++launchEpoch)));
        }
        return;
      }
    }
    const presets = total <= 10 ? [1, 5] : [10, 20, 30, 50];
    if (typeof c.tier === "number" && c.tier < total && !presets.includes(c.tier)) {
      presets.push(c.tier);
      presets.sort((a, b) => a - b);
    }
    const tiers = [...presets.filter((n) => n < total), "all"];
    if (!tiers.includes(c.tier)) c.tier = "all";
    const draw2 = button(`▶ 开始${modeNames[c.mode]} →`, () => {
      void app2.start({ ...app2.config(), tier: c.tier });
    }, "primary launch", !total);
    const tierRow = el("div", "row tiers");
    const renderTiers = () => tierRow.replaceChildren(...tiers.map((n) => chip(n === "all" ? "全部" : `${n} 题`, c.tier === n, () => {
      c.tier = p[field] = n;
      app2.touchConfig();
      void app2.savePrefs();
      renderTiers();
    })));
    renderTiers();
    const quick = row();
    function change() {
      app2.touchConfig();
      void app2.savePrefs();
      void launchControls(app2, entries, box, ++launchEpoch);
    }
    if (isExam) quick.append(el("h3", "", "时长"), ...[30, 60, 90, 120].map((n) => chip(`${n} 分钟`, p.examDurationMinutes === n, () => {
      p.examDurationMinutes = n;
      change();
    })));
    else if (c.mode === "random") quick.append(
      toggle("仅抽未做新题", p.randomOnlyUnseen, (v) => {
        p.randomOnlyUnseen = v;
        change();
      }),
      toggle("排除已做对/已掌握", p.randomSkipMastered, (v) => {
        p.randomSkipMastered = v;
        change();
      })
    );
    else {
      quick.append(
        toggle("仅从未做题继续", p.sequentialOnlyUnseen, (v) => {
          p.sequentialOnlyUnseen = v;
          change();
        }),
        toggle("跳过已掌握", p.sequentialSkipMastered, (v) => {
          p.sequentialSkipMastered = v;
          change();
        })
      );
      if (entries.some((e) => app2.cursors[cursorKey(e.bankId, c)] > 0)) {
        quick.append(button("已记住进度 · 从头开始", () => app2.clearSequentialCursors(), "link"));
      }
    }
    controls.append(el("div", "between", el("h3", "", "本轮题量"), muted(`可用 ${total} 题`)), tierRow, quick, draw2);
  }
  var launchEpoch = 0;
  function advancedFilters(app2, scope, entries, launch) {
    const p = app2.prefs;
    const status = row();
    const body = el("div", "advanced-filters-body stack");
    const details = el(
      "details",
      "advanced-filters",
      el("summary", "", el("strong", "", "按章节 / 考点 / 题库精细筛选"), status),
      body
    );
    const reset = () => {
      app2.resetFilters(null);
      p.proofMode = "no_proof";
      app2.touchConfig();
      void app2.savePrefs();
      app2.refresh();
    };
    function summary() {
      const parts = [];
      if (entries.length !== scope.length) parts.push(`${entries.length} 题库`);
      if (!p.selectedScopedCats.includes("all")) parts.push(`${p.selectedScopedCats.length} 章节`);
      if (app2.tags.length) parts.push(`${app2.tags.length} 标签`);
      if (!p.selectedOriginTypes.includes("all")) parts.push(`${p.selectedOriginTypes.length} 原卷题型`);
      const mode = app2.config().proofMode;
      if (mode !== "no_proof" && entries.some((e) => e.proofCount)) parts.push(proofModes2.find(([id]) => id === mode)[1]);
      status.replaceChildren(muted(parts.length ? `已选 ${parts.join(" · ")}` : "全部章节 · 默认设置"));
      if (parts.length) status.append(button("重置", reset, "link"));
    }
    function update() {
      app2.touchConfig();
      void app2.savePrefs();
      summary();
      void launchControls(app2, entries, launch, ++launchEpoch);
    }
    function populate() {
      if (body.childElementCount) return;
      if (scope.length > 1 || app2.currentSubject === ALL_SUBJECTS) {
        const choose = (ids2) => {
          app2.resetFilters(ids2);
          app2.touchConfig();
          void app2.savePrefs();
          app2.refresh();
        };
        body.append(el("div", "between", el("h3", "", "题库"), button("全选", () => choose(null), "link")));
        const groups = /* @__PURE__ */ new Map();
        const ids = entries.map((e) => e.bankId);
        for (const entry of scope) {
          const subject2 = subjectOfEntry(entry);
          if (!groups.has(subject2)) groups.set(subject2, el("div", "subject", el("h3", "", subject2)));
          const selected = ids.includes(entry.bankId);
          const bank = chip("", selected, () => choose(multi(ids, entry.bankId)));
          bank.disabled = selected && ids.length === 1 && app2.currentSubject !== ALL_SUBJECTS;
          bank.classList.add("bank");
          bank.title = `${entry.description} · ${entry.fileName}`;
          bank.append(
            el("strong", "", `${selected ? "✓ " : ""}${entry.title}`),
            muted(`${entry.totalCount} 题${entry.proofCount ? ` · 证明 ${entry.proofCount}` : ""}`)
          );
          groups.get(subject2).append(bank);
        }
        body.append(...groups.values());
      }
      const secondary = row();
      const save = () => {
        app2.touchConfig();
        void app2.savePrefs();
      };
      if (p.studyMode === "random") secondary.append(toggle("智能加权", p.smartWeight, (v) => {
        p.smartWeight = v;
        save();
      }));
      secondary.append(toggle("选项随机乱序", p.shuffleOptions, (v) => {
        p.shuffleOptions = v;
        save();
      }));
      if (p.studyMode !== "exam") secondary.append(toggle("答对自动下一题", p.autoNext, (v) => {
        p.autoNext = v;
        save();
      }));
      body.append(filters(app2, entries, update), secondary);
    }
    summary();
    details.open = advancedFiltersOpen;
    if (details.open) populate();
    details.ontoggle = () => {
      advancedFiltersOpen = details.open;
      if (details.open) populate();
    };
    return details;
  }
  function homeView(app2, root2) {
    const { prefs: p, savedSession: saved } = app2;
    const current = app2.currentSubject;
    const strip = row();
    for (const { name, label, reserved } of subjectChoices(app2)) {
      const pill = chip(label + (reserved ? " · 待导入" : ""), current === name, () => {
        if (current !== name) switchSubject(app2, name);
      });
      pill.className = `subject-pill${current === name ? " active" : ""}${reserved ? " reserved" : ""}`;
      strip.append(pill);
    }
    root2.append(el("div", "between subject-strip", strip, button("+ 导入题库", () => dataModal(app2), "link")));
    if (saved) {
      const submitted = saved.submittedAt !== void 0;
      const recovery = el("section", "between panel recovery", el(
        "strong",
        "",
        `${submitted ? "已交卷 · 待自评结算" : "未完成"} · ${saved.title}　${saved.currentIndex + 1} / ${saved.items.length}`
      ), row(
        button(submitted ? "放弃并结算" : "放弃进度", async () => {
          const text = submitted ? "尚未自评的证明题将按不会做计分并完成结算。此操作不可撤销。" : "仅清除未完成的会话，已结算记录会保留。";
          if (!await confirmDialog(submitted ? "放弃自评并结算？" : "放弃本轮？", text)) return;
          try {
            await app2.forfeit();
          } catch (error) {
            toast(String(error));
          }
          app2.refresh();
        }),
        button(submitted ? "继续自评 / 结算" : "继续答题", () => {
          void app2.resume();
        }, "primary")
      ));
      root2.append(recovery);
    }
    const scope = app2.subjectBankIds(current).map((id) => app2.entries.get(id));
    const entries = app2.selectedIds.map((id) => app2.entries.get(id));
    const { done, total, studied, panel } = overview(app2, scope, Date.now());
    const diagnostic = el("section", "panel stack");
    const sidebar = el("aside", "stack", panel, diagnostic);
    const setup = scope.length ? el("section", "panel stack setup") : emptySubject(app2);
    root2.append(el("div", "layout", setup, sidebar));
    void diagnostics(app2, diagnostic, scope, studied).catch((error) => {
      diagnostic.replaceChildren(el("h2", "", "薄弱点诊断"), muted(String(error)), button("重新载入", app2.refresh));
    });
    if (!scope.length) return;
    const launch = el("div", "launch-controls");
    const change = () => {
      app2.touchConfig();
      void app2.savePrefs();
      app2.refresh();
    };
    setup.append(el("div", "between", el("h1", "", current === ALL_SUBJECTS ? "全部学科" : current), muted(`已做 ${done} / ${total} 题`)));
    const modeRow = el("div", "modes");
    for (const [id, icon, detail] of modes2) {
      const mode = chip("", p.studyMode === id, () => {
        p.studyMode = id;
        change();
      });
      mode.append(el("span", "mode-icon", icon), el("strong", "", modeNames[id]), muted(detail));
      modeRow.append(mode);
    }
    setup.append(modeRow, launch, advancedFilters(app2, scope, entries, launch));
    void launchControls(app2, entries, launch, ++launchEpoch);
  }

  // src/ui/scratchpad.ts
  var pageWidth = 1200;
  var pageHeight = 540;
  var tools = [["黑笔", "#17202b"], ["蓝笔", "#195fd4"], ["红笔", "#ce3030"], ["橡皮", ""]];
  var Scratchpad = class {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.pages = /* @__PURE__ */ new Map();
      this.ink = tools[0][1];
      this.width = 4;
      this.open = false;
      this.canvas = el("canvas");
      this.panel = el("aside", "scratch", this.canvas);
      this.strokes = [];
      this.cssWidth = 0;
      // Moving a window between displays can change DPR without changing the CSS box.
      this.watchResolution = () => {
        this.resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        this.resolution.addEventListener("change", this.watchResolution, { once: true });
        this.resize(this.canvas.getBoundingClientRect());
      };
      const canvas = this.canvas;
      canvas.style.aspectRatio = `${pageWidth} / ${pageHeight}`;
      canvas.setAttribute("aria-label", "本题草稿");
      this.ctx = canvas.getContext("2d");
      this.resizeObserver = new ResizeObserver(([entry]) => this.resize(entry.contentRect));
      this.resizeObserver.observe(canvas);
      this.watchResolution();
      const toolbar = row();
      const size = el("input");
      size.type = "range";
      size.min = "1";
      size.max = "18";
      size.value = String(this.width);
      size.setAttribute("aria-label", "笔画宽度");
      size.oninput = () => {
        this.width = size.valueAsNumber;
      };
      const pens = tools.map(([name, ink]) => chip(name, ink === this.ink, () => {
        this.ink = ink;
        pens.forEach((pen, i) => pen.setAttribute("aria-pressed", String(tools[i][1] === ink)));
      }));
      toolbar.append(
        ...pens,
        el("label", "toggle", "粗细", size),
        button("撤销一笔", () => {
          this.endStroke();
          this.strokes.pop();
          this.redraw();
        }),
        button("清空", () => {
          this.endStroke();
          this.strokes.length = 0;
          this.redraw();
        })
      );
      this.panel.prepend(toolbar);
      canvas.onpointerdown = (e) => {
        if (this.active || e.button !== 0) return;
        const rect = canvas.getBoundingClientRect();
        this.resize(rect);
        const x = (e.clientX - rect.left) * pageWidth / rect.width;
        const y = (e.clientY - rect.top) * pageHeight / rect.height;
        canvas.setPointerCapture(e.pointerId);
        const path = new Path2D();
        path.moveTo(x, y);
        path.lineTo(x + 0.01, y);
        const stroke = { path, ink: this.ink, width: this.ink ? this.width : this.width * 6 };
        this.strokes.push(stroke);
        this.active = { id: e.pointerId, stroke, x: x + 0.01, y };
        this.draw(stroke);
      };
      canvas.onpointermove = (e) => {
        const active = this.active;
        if (!active || active.id !== e.pointerId) return;
        const rect = canvas.getBoundingClientRect();
        const x = (e.clientX - rect.left) * pageWidth / rect.width;
        const y = (e.clientY - rect.top) * pageHeight / rect.height;
        active.stroke.path.lineTo(x, y);
        const ctx = this.ctx;
        ctx.beginPath();
        ctx.moveTo(active.x, active.y);
        ctx.lineTo(x, y);
        ctx.stroke();
        active.x = x;
        active.y = y;
      };
      canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = (e) => {
        if (this.active?.id === e.pointerId) this.endStroke();
      };
    }
    endStroke() {
      const id = this.active?.id;
      this.active = void 0;
      if (id !== void 0 && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    }
    resize({ width, height }) {
      if (!width || !height) return;
      const canvas = this.canvas;
      const w = Math.round(width * window.devicePixelRatio);
      const h = Math.round(height * window.devicePixelRatio);
      if (this.cssWidth === width && canvas.width === w && canvas.height === h) return;
      this.cssWidth = width;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      this.ctx.setTransform(w / pageWidth, 0, 0, h / pageHeight, 0, 0);
      this.ctx.lineJoin = this.ctx.lineCap = "round";
      this.redraw();
    }
    draw(stroke) {
      this.ctx.globalCompositeOperation = stroke.ink ? "source-over" : "destination-out";
      this.ctx.strokeStyle = stroke.ink || "black";
      this.ctx.lineWidth = stroke.width * pageWidth / this.cssWidth;
      this.ctx.stroke(stroke.path);
    }
    redraw() {
      this.ctx.clearRect(0, 0, pageWidth, pageHeight);
      for (const stroke of this.strokes) this.draw(stroke);
    }
    dispose() {
      this.endStroke();
      this.resizeObserver.disconnect();
      this.resolution?.removeEventListener("change", this.watchResolution);
      this.pages.clear();
      this.strokes = [];
      this.panel.remove();
    }
    mount(key, container) {
      this.endStroke();
      const page = this.pages.get(key) ?? [];
      if (this.strokes !== page) {
        this.strokes = page;
        this.pages.set(key, page);
        this.redraw();
      }
      this.panel.hidden = !this.open;
      container.append(this.panel);
      const trigger = button("📝 草稿板", () => {
        this.open = !this.open;
        if (!this.open) this.endStroke();
        this.panel.hidden = !this.open;
        trigger.setAttribute("aria-expanded", String(this.open));
      });
      trigger.setAttribute("aria-expanded", String(this.open));
      return trigger;
    }
  };

  // src/ui/quiz-view.ts
  var pad;
  var labels = { right: "回答正确", wrong: "回答错误", dont_know: "不会做 / 未作答", verifying: "请核对证明", unanswered: "未作答" };
  var responded = (it) => it.selectedOrigIds.length > 0 || it.proofFirstPick === "know";
  function quizView(app2, root2, signal) {
    const s = app2.session;
    if (pad && pad.sessionId !== s.id) {
      pad.dispose();
      pad = void 0;
    }
    const index = s.currentIndex;
    const item = s.items[index];
    const q = item.question;
    const key = keyOf(q);
    const exam = s.mode === "exam";
    const review = s.finished;
    const testing = exam && s.submittedAt === void 0;
    const selfCheck = !review && item.status === "verifying";
    const canPick = !review && !selfCheck && (testing || !item.countedInStats);
    const reveal = review || selfCheck || item.countedInStats;
    const counted = s.items.filter((it) => it.countedInStats).length;
    const done = testing || review ? s.items.filter(responded).length : counted;
    const last = index === s.items.length - 1;
    const timer = el("strong", "timer");
    let submitting = false;
    function expire() {
      if (submitting || !testing) return;
      submitting = true;
      document.querySelectorAll("dialog[open]").forEach((node) => node.close());
      void app2.submitExam();
    }
    function expiredGuard() {
      if (testing && Date.now() >= deadlineOf(s)) {
        expire();
        return true;
      }
      return false;
    }
    function tick() {
      const seconds = remaining(s);
      timer.textContent = clock(seconds);
      timer.classList.toggle("urgent", seconds < 300);
      if (!seconds && !signal.aborted) expire();
    }
    if (testing) {
      tick();
      if (signal.aborted) return;
      const interval = window.setInterval(tick, 500);
      signal.addEventListener("abort", () => clearInterval(interval));
      document.addEventListener("visibilitychange", tick, { signal });
      window.addEventListener("pagehide", () => {
        void app2.saveSession();
      }, { signal });
    }
    signal.addEventListener("abort", () => {
      if (pad?.sessionId === s.id && app2.view !== "quiz" && app2.view !== "review") {
        pad.dispose();
        pad = void 0;
      }
    }, { once: true });
    function repaint() {
      void app2.saveSession();
      app2.refresh();
    }
    function move(to) {
      if (selfCheck || to < 0 || to >= s.items.length) return;
      app2.goTo(to);
    }
    async function finish() {
      if (review) return app2.go("summary");
      if (selfCheck) return;
      if (expiredGuard()) return;
      const unfinished = testing ? s.items.length - done : s.items.length - counted;
      if (testing || unfinished > 0) {
        const title2 = testing ? "确认交卷评分？" : "提前结算本轮？";
        const detail = `还有 ${unfinished} 题未作答。` + (testing ? "未作答记为不会做，交卷后不可改答。" : "仅统计已作答题目。");
        if (!await confirmDialog(title2, detail) || signal.aborted) return;
        if (expiredGuard()) return;
      }
      if (testing) await app2.submitExam();
      else await app2.finish();
    }
    function afterAnswer() {
      app2.refresh();
      if (app2.session !== s || item.status !== "right" || !app2.prefs.autoNext) return;
      const card2 = root2.firstElementChild;
      window.setTimeout(() => {
        if (app2.session !== s || !card2?.isConnected || document.querySelector("dialog[open]") || document.activeElement?.matches("textarea,input")) return;
        const current = s.currentIndex;
        if (s.items[current] !== item || current >= s.items.length - 1) return;
        app2.goTo(current + 1);
      }, 550);
    }
    function submitChoices() {
      if (!canPick || testing || q.kind !== "choice" || !item.selectedOrigIds.length) return;
      app2.answer(item, judgeChoiceQuestion(q, item.selectedOrigIds).outcome);
      afterAnswer();
    }
    function pick(id) {
      if (!canPick || q.kind !== "choice") return;
      if (expiredGuard()) return;
      const selected = item.selectedOrigIds;
      if (selected.includes(id)) item.selectedOrigIds = selected.filter((x) => x !== id);
      else item.selectedOrigIds = q.mode === "multiple" ? [...selected, id] : [id];
      if (!testing && q.mode === "single") submitChoices();
      else repaint();
    }
    function skip() {
      if (!canPick) return;
      if (expiredGuard()) return;
      item.selectedOrigIds = [];
      if (q.kind === "proof") item.proofFirstPick = "dont_know";
      if (testing) return repaint();
      app2.answer(item, "dont_know");
      afterAnswer();
    }
    function flag() {
      if (review || selfCheck) return;
      item.flagged = !item.flagged;
      repaint();
    }
    function favorite() {
      app2.toggleFavorite(q);
      repaint();
    }
    function master() {
      app2.toggleMastered(q);
      repaint();
    }
    function bookmark() {
      if (app2.stats[key]?.inWrongBook) app2.removeWrong([key]);
      else app2.addWrong(q);
      repaint();
    }
    const finishLabel = review ? "返回报告" : testing ? "交卷评分" : counted < s.items.length ? "提前结算本轮" : "查看报告";
    const tools2 = row();
    const card = el("article", "panel question stack");
    if (!pad || pad.sessionId !== s.id) pad = new Scratchpad(s.id);
    const padSlot = el("div", "pad-slot");
    tools2.append(pad.mount(key, padSlot));
    if (!review && !selfCheck) tools2.append(button(item.flagged ? "🚩 取消标记" : "🚩 标记不确定", flag, item.flagged ? "flagged" : ""));
    if (!selfCheck) tools2.append(button(finishLabel, () => {
      void finish();
    }, testing ? "primary" : ""));
    const title = review ? `${s.title} · 答案回顾` : exam && selfCheck ? "交卷后 · 证明自评" : s.title;
    root2.append(el("div", "between quiz-heading", row(el("h1", "", title), ...testing ? [timer] : []), tools2));
    const rec = app2.stats[key];
    const actions = row();
    if (!selfCheck) {
      const star = chip(rec?.isFavorite ? "★ 已收藏" : "☆ 收藏", !!rec?.isFavorite, favorite);
      star.classList.add("favorite");
      actions.append(star);
      if (!testing) {
        const mastered = getMasteryStatus(rec, Date.now()) === "mastered";
        const mastery = chip(mastered ? "✓ 已掌握（取消）" : "✓ 标为已掌握", mastered, master);
        mastery.classList.add("mastered");
        actions.append(mastery);
      }
      actions.append(button(rec?.inWrongBook ? "移出错题本" : "加入错题本", bookmark, "link"));
    }
    card.append(
      el("div", "between", muted(`${q.bankTitle} · ${q.id} ${q.sourceRef}`), actions),
      stem(q, index + 1),
      padSlot
    );
    if (q.kind === "choice") card.append(choices2(q, item.displayOptions, item.selectedOrigIds, reveal, pick));
    else if (canPick) {
      card.append(
        muted(testing ? "请在纸上或草稿板作答，交卷后对照采分点自评。" : "请先独立证明，再对照标准过程核对。"),
        row(
          button(testing ? "已作答" : "会做 · 核对证明", () => {
            if (expiredGuard()) return;
            item.proofFirstPick = "know";
            if (!testing) item.status = "verifying";
            repaint();
          }, item.proofFirstPick === "know" ? "primary" : ""),
          button(testing ? "跳过" : "不会做", skip, item.proofFirstPick === "dont_know" ? "flagged" : "")
        )
      );
    }
    if (reveal) {
      const feedback = el("strong", `result ${item.status}`, labels[item.status]);
      if (item.autoAddedThisTurn) feedback.append(" · 已自动加入错题本");
      if (item.graduatedThisTurn) feedback.append(" · 已毕业");
      card.append(feedback, explanation(q, item.displayOptions));
      if (selfCheck) {
        const judge = (correct) => {
          app2.verifyProof(item, correct);
          if (!exam) afterAnswer();
        };
        card.append(row(button("有疏漏", () => judge(false)), button("核对无误", () => judge(true), "primary")));
      }
    }
    if (!selfCheck) {
      const actions2 = row();
      if (!testing && canPick && q.kind === "choice") {
        actions2.append(button("不会做（看答案）", skip));
        if (q.mode === "multiple") actions2.append(button("确认提交", submitChoices, "primary", !item.selectedOrigIds.length));
      }
      card.append(el(
        "div",
        "between divider",
        button("← 上一题", () => move(index - 1), "", !index),
        actions2,
        last ? button(finishLabel, () => {
          void finish();
        }, "primary") : button("下一题 →", () => move(index + 1), "primary")
      ));
    }
    if (reveal && !selfCheck) card.append(noteEditor(app2, q));
    const aside = el("aside", "panel stack sheet", el(
      "div",
      "between",
      el("h2", "", "答题卡"),
      muted(`第 ${index + 1} / ${s.items.length} 题`)
    ), progress(done / s.items.length));
    if (!selfCheck) {
      const grid = el("div", "sheet-grid");
      s.items.forEach((it, i) => {
        const isResponded = responded(it);
        const status = testing ? isResponded ? "picked" : "" : review ? isResponded ? it.status : "unanswered" : it.status;
        const cell = button(String(i + 1), () => move(i), status);
        if (i === index) cell.setAttribute("aria-current", "step");
        if (it.flagged) cell.classList.add("marked");
        const detail = testing ? isResponded ? "已答" : "未答" : review ? isResponded ? labels[it.status] : labels.unanswered : labels[it.status];
        cell.title = `${it.flagged ? "已标记 · " : ""}${detail}`;
        grid.append(cell);
      });
      aside.append(muted(`已答 ${done} 题 · 标记 ${s.flaggedKeys.length} 题`), grid);
      if (!testing && !review) aside.append(toggle("答对自动下一题", app2.prefs.autoNext, (v) => {
        app2.prefs.autoNext = v;
        void app2.savePrefs();
        repaint();
      }));
      aside.append(muted(`A–H / 1–8 选择 · H 不会做 · S 错题本 · V 收藏${testing ? "" : " · M 已掌握"} · F 标记 · ← → 翻题 · Enter 提交多选或下一题。字母与选项冲突时用 Shift + H / F 执行操作。`));
    } else aside.append(muted("请逐项核对证明过程后再继续。"));
    root2.append(el("div", "layout quiz-layout", card, aside));
    if (selfCheck) return;
    document.addEventListener("keydown", (e) => {
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || document.querySelector("dialog[open]") || document.activeElement?.matches("input,textarea,select,[contenteditable]")) return;
      if (e.key === "Enter" && document.activeElement?.matches("button:focus-visible")) return;
      const k = e.key.toUpperCase();
      const opt = /^[1-8]$/.test(k) ? item.displayOptions[Number(k) - 1] : item.displayOptions.find((o) => o.displayKey === k);
      if (opt && canPick && !(e.shiftKey && (k === "H" || k === "F"))) pick(opt.origId);
      else if (k === "H") skip();
      else if (k === "S") bookmark();
      else if (k === "V") favorite();
      else if (k === "M" && !testing) master();
      else if (k === "F") flag();
      else if (e.key === "ArrowLeft") move(index - 1);
      else if (e.key === "Enter" && canPick && !testing && q.mode === "multiple") submitChoices();
      else if (e.key === "Enter" && last) void finish();
      else if (e.key === "ArrowRight" || e.key === "Enter") move(index + 1);
      else return;
      e.preventDefault();
    }, { signal });
  }

  // src/ui/summary-view.ts
  function breakdown(label, groups) {
    const node = el("section", "panel stack", el("h2", "", `${label}诊断`));
    if (!groups.length) {
      node.append(muted(`没有可统计的${label}。`));
      return node;
    }
    const body = el("tbody");
    for (const g of groups) body.append(el(
      "tr",
      "",
      el("td", "", g.name),
      el("td", "", String(g.total)),
      el("td", "", `${g.correct} / ${g.wrong}`),
      el("td", "", g.correct + g.wrong ? percent(g.accuracy) : "—", progress(g.accuracy))
    ));
    node.append(el("div", "table-scroll", el("table", "", el("thead", "", el(
      "tr",
      "",
      ...[label, "题数", "对 / 错", "正确率"].map((text) => el("th", "", text))
    )), body)));
    return node;
  }
  function summaryView(app2, root2) {
    const s = app2.session;
    const exam = s.mode === "exam";
    const responded2 = (it) => it.selectedOrigIds.length > 0 || it.proofFirstPick === "know";
    const graded = s.items.filter((it) => it.countedInStats);
    const report2 = gradeExamPaper(graded, Math.floor((s.updatedAt - s.createdAt) / 1e3));
    const unattempted = s.items.filter((it) => exam ? !responded2(it) : it.status === "unanswered");
    const incorrect = s.items.filter((it) => !unattempted.includes(it) && (it.status === "wrong" || it.status === "dont_know"));
    const retry = incorrect;
    const review = (index) => {
      s.currentIndex = index;
      app2.go("review");
    };
    const changes = (label, items) => {
      const section = el("section", "panel stack", el("h2", "", `${label} · ${items.length} 题`));
      for (const it of items) {
        const i = s.items.indexOf(it);
        section.append(button(`${i + 1}. ${it.question.stem.slice(0, 80)}`, () => review(i), "link excerpt"));
      }
      return section;
    };
    const metrics = el("div", "metrics");
    for (const [label, text] of [
      ["得分", `${report2.score} / 100`],
      ["正确率", percent(report2.accuracy)],
      ["答对", `${report2.correct} / ${report2.total}`],
      ["用时", clock(report2.durationSeconds)]
    ]) {
      metrics.append(el("div", "", muted(label), el("strong", "", text)));
    }
    const actions = row(
      button("回顾全部答案", () => review(0), "primary"),
      button(`重练未掌握（${retry.length}）`, () => app2.drill(retry.map((it) => it.question), "重练未掌握"), "", !retry.length),
      button("再来一轮", () => app2.repeat(s)),
      button("前往错题本", () => app2.go("wrongbook")),
      button("返回主页", () => app2.go("home"))
    );
    if (incorrect.length) actions.append(button("查看错题", () => review(s.items.indexOf(incorrect[0])), "link"));
    root2.append(
      el("h1", "", `${s.title} · ${s.mode === "exam" ? "考试报告" : "本轮报告"}`),
      el("section", "panel stack", metrics, muted(`本轮共 ${s.items.length} 题，计分 ${graded.length} 题，未作答 ${unattempted.length} 题。诊断正确率按判对与判错的题目计算，未选答案不计入分母。`), actions),
      el(
        "div",
        "columns",
        changes("新自动入本", graded.filter((it) => it.autoAddedThisTurn)),
        changes("新毕业", graded.filter((it) => it.graduatedThisTurn))
      ),
      el("div", "columns", breakdown("章节", report2.byCategory), breakdown("考点", report2.byTag))
    );
  }

  // src/ui/browse-view.ts
  var levels = {
    favorite: "⭐ 收藏夹",
    today: "今日已完成",
    today_wrong: "今日做错/不会",
    done: "全部已做",
    unseen: "未做",
    learning: "学习中",
    mastered: "已掌握",
    shaky: "易错",
    wrongbook: "错题本",
    due: "待复习"
  };
  var masteryLabels = {
    unseen: "未做",
    learning: "学习中",
    mastered: "已掌握",
    shaky: "易错",
    wrongbook: "错题本",
    due: "待复习"
  };
  var outcomeLabels = { right: "今日答对", wrong: "今日答错", dont_know: "今日不会做" };
  var pageSize = 20;
  function localDateKey(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function summarizeTodayAttempts(log, now = Date.now()) {
    const today = localDateKey(now);
    const map = /* @__PURE__ */ new Map();
    for (const entry of log) {
      if (!entry || localDateKey(entry.ts) !== today) continue;
      const prev = map.get(entry.key);
      const isWrong = entry.outcome !== "right";
      if (!prev) {
        map.set(entry.key, { count: 1, lastTs: entry.ts, lastOutcome: entry.outcome, hasWrong: isWrong });
      } else {
        prev.count += 1;
        if (isWrong) prev.hasWrong = true;
        if (entry.ts >= prev.lastTs) {
          prev.lastTs = entry.ts;
          prev.lastOutcome = entry.outcome;
        }
      }
    }
    return map;
  }
  async function browseView(app2, root2, signal) {
    const ids = app2.subjectBankIds();
    if (!ids.length) {
      app2.browseInitialLevel = "";
      root2.append(emptySubject(app2));
      return;
    }
    const banks = await app2.ensureBanksLoaded(ids);
    if (signal.aborted) return;
    const questions = banks.flatMap((b) => b.questions);
    const filters2 = el("div", "row filters");
    const results = el("div", "stack");
    const actions = el("div", "between");
    const scopes = row();
    let bank = "", chapter = "", tag = "", kind = "", keyword = "";
    let level = app2.browseInitialLevel;
    app2.browseInitialLevel = "";
    let page = 1;
    const expanded = /* @__PURE__ */ new Set();
    let matches2 = [];
    const query = search("检索题号、题干、选项、解析或笔记", 200, (v) => {
      keyword = v;
      page = 1;
      render2();
    });
    signal.addEventListener("abort", query.cancel, { once: true });
    function start(sequential2) {
      query.flush();
      if (!matches2.length) return;
      const title = level === "favorite" ? "收藏夹重练" : level === "today" ? "今日已完成重练" : level === "today_wrong" ? "今日错题重练" : sequential2 ? "检索 · 顺序刷题" : "检索 · 随机刷题";
      if (sequential2) app2.drill(matches2, title, "sequential");
      else app2.drill(matches2, title);
    }
    const count2 = muted("");
    const sequential = button("顺序刷题", () => start(true));
    const random = button("随机刷题", () => start(false), "primary");
    actions.append(count2, row(sequential, random));
    function filter() {
      page = 1;
      if (!query.flush()) render2();
    }
    function updateScopes() {
      const categories = /* @__PURE__ */ new Map();
      const tags = /* @__PURE__ */ new Set();
      for (const q of questions) {
        if (bank && bank !== q.bankId) continue;
        categories.set(chapterOf(q), banks.length > 1 && !bank ? `${q.bankTitle} · ${q.category}` : q.category);
        for (const t of q.tags) tags.add(t);
      }
      scopes.replaceChildren(
        select("章节", [["", "全部章节"], ...categories], chapter, (v) => {
          chapter = v;
          filter();
        }),
        select("标签", [["", "全部标签"], ...Array.from(tags, (t) => [t, t])], tag, (v) => {
          tag = v;
          filter();
        })
      );
    }
    function render2() {
      const now = Date.now();
      const todayKey = localDateKey(now);
      const todayMap = summarizeTodayAttempts(app2.log, now);
      matches2 = questions.filter((q) => {
        if (bank && q.bankId !== bank || chapter && chapterOf(q) !== chapter || tag && !q.tags.includes(tag)) return false;
        if (kind && kind !== q.kind && kind !== q.mode) return false;
        const key = keyOf(q);
        const rec = app2.stats[key];
        const todayInfo = todayMap.get(key);
        if (level === "favorite") {
          if (!rec?.isFavorite) return false;
        } else if (level === "today") {
          const practicedToday = Boolean(todayInfo) || Boolean(rec && rec.attempts > 0 && rec.lastPracticedAt > 0) && localDateKey(rec.lastPracticedAt) === todayKey;
          if (!practicedToday) return false;
        } else if (level === "today_wrong") {
          if (!todayInfo || !todayInfo.hasWrong) return false;
        } else if (level === "done") {
          if (!rec || rec.attempts <= 0) return false;
        } else if (level === "due" ? !isDueForReview(rec, now) : level && getMasteryStatus(rec, 0) !== level) {
          return false;
        }
        return matchesKeyword(q, keyword, rec?.note);
      });
      if (level === "favorite") {
        matches2.sort((a, b) => (app2.stats[keyOf(b)]?.favoritedAt ?? 0) - (app2.stats[keyOf(a)]?.favoritedAt ?? 0));
      } else if (level === "today" || level === "today_wrong") {
        matches2.sort((a, b) => {
          const ka = keyOf(a), kb = keyOf(b);
          const ta = todayMap.get(ka)?.lastTs ?? app2.stats[ka]?.lastPracticedAt ?? 0;
          const tb = todayMap.get(kb)?.lastTs ?? app2.stats[kb]?.lastPracticedAt ?? 0;
          return tb - ta;
        });
      }
      count2.textContent = `共 ${matches2.length} 题 · 按当前筛选结果开始`;
      sequential.disabled = random.disabled = !matches2.length;
      const pages = Math.ceil(matches2.length / pageSize);
      page = Math.min(page, pages || 1);
      results.replaceChildren();
      if (!matches2.length) {
        results.append(el("div", "panel empty", level === "favorite" ? "收藏夹还是空的，做题或浏览时点「☆ 收藏」即可收藏经典好题。" : level === "today" ? "今天还没有已完成的题目，去刷几道再来查看吧。" : "没有匹配的题目，请调整筛选。"));
      }
      const start2 = (page - 1) * pageSize;
      matches2.slice(start2, start2 + pageSize).forEach((q, index) => {
        const key = keyOf(q);
        const status = el("span", "pill");
        const todayInfo = todayMap.get(key);
        const answer = el("div");
        const expand = button("", () => {
          if (expanded.has(key)) expanded.delete(key);
          else expanded.add(key);
          updateAnswer();
        }, "link");
        function updateAnswer() {
          const open = expanded.has(key);
          if (open) answer.append(explanation(q));
          else answer.replaceChildren();
          expand.textContent = open ? "收起答案与解析" : "展开答案与解析";
          expand.setAttribute("aria-expanded", String(open));
        }
        updateAnswer();
        const favorite = button("", () => change("favorite"), "chip favorite");
        const mastery = button("", () => change("mastery"), "chip mastered");
        const bookmark = button("", () => change("wrongbook"));
        function updateStatus() {
          const rec = app2.stats[key];
          const state = getMasteryStatus(rec, 0);
          const currentTime = Date.now();
          const mastered = getMasteryStatus(rec, currentTime) === "mastered";
          const times = todayInfo && todayInfo.count > 1 ? ` ×${todayInfo.count}` : "";
          const today = todayInfo ? `${outcomeLabels[todayInfo.lastOutcome]}${times} · ` : "";
          status.textContent = (rec?.isFavorite ? "⭐ " : "") + today + masteryLabels[state] + (isDueForReview(rec, currentTime) ? " · 待复习" : "");
          status.classList.toggle("mastered", mastered);
          status.classList.toggle("favorite", !!rec?.isFavorite);
          favorite.textContent = rec?.isFavorite ? "★ 已收藏" : "☆ 收藏";
          favorite.setAttribute("aria-pressed", String(!!rec?.isFavorite));
          mastery.textContent = mastered ? "取消掌握" : "✓ 标为已掌握";
          mastery.setAttribute("aria-pressed", String(mastered));
          bookmark.textContent = rec?.inWrongBook ? "已在错题本" : "加入错题本";
          bookmark.disabled = !!rec?.inWrongBook;
        }
        function change(action) {
          if (query.flush() && !matches2.includes(q)) return;
          if (action === "favorite") app2.toggleFavorite(q);
          else if (action === "mastery") app2.toggleMastered(q);
          else app2.addWrong(q);
          const refilter = action === "favorite" ? level === "favorite" : level in masteryLabels;
          if (refilter || !bookmark.isConnected) {
            render2();
            const links = results.querySelectorAll("button[aria-expanded]");
            (links[Math.min(index, links.length - 1)] ?? query).focus();
          } else {
            updateStatus();
            if (action === "wrongbook") expand.focus({ preventScroll: true });
          }
        }
        updateStatus();
        results.append(el(
          "article",
          "panel stack",
          el(
            "div",
            "between",
            muted(`${q.bankTitle} · ${q.id} ${q.sourceRef}`),
            status
          ),
          stem(q, start2 + index + 1),
          choices2(q, displayOptions(q), [], false),
          el("div", "between", expand, row(favorite, mastery, bookmark)),
          answer
        ));
      });
      results.append(pager(page, pages, (next) => {
        if (query.flush()) return;
        page = next;
        render2();
        results.querySelector("button[aria-expanded]")?.focus({ preventScroll: true });
        root2.scrollIntoView();
      }));
    }
    filters2.append(
      query,
      select("题库", [["", "全部题库"], ...banks.map((b) => [b.bankId, b.title])], bank, (v) => {
        bank = v;
        chapter = tag = "";
        updateScopes();
        filter();
      }),
      scopes,
      select("题型", [["", "全部题型"], ["choice", "选择题"], ["single", "单选"], ["multiple", "多选"], ["proof", "证明题"]], kind, (v) => {
        kind = v;
        filter();
      }),
      select("掌握状态", [["", "全部状态"], ...Object.entries(levels)], level, (v) => {
        level = v;
        filter();
      })
    );
    root2.append(el("h1", "", "题库浏览"), el("section", "panel stack", filters2, actions), results);
    updateScopes();
    render2();
  }

  // src/ui/wrongbook-view.ts
  var pageSize2 = 25;
  function selfTest(q, revealAll, tests) {
    const box = el("div", "stack");
    const options = displayOptions(q);
    const key = keyOf(q);
    const state = tests.get(key) ?? { selected: /* @__PURE__ */ new Set(), reveal: false, graded: false };
    function show(graded) {
      state.reveal = true;
      state.graded = graded;
      tests.set(key, state);
      render2();
      box.querySelector("button.link")?.focus({ preventScroll: true });
    }
    function render2() {
      const reveal = revealAll || state.reveal;
      const picks = [...state.selected];
      const list = choices2(q, options, picks, reveal, (id) => {
        tests.set(key, state);
        if (state.selected.has(id)) state.selected.delete(id);
        else state.selected.add(id);
        if (q.mode === "single") return show(true);
        const option = list.children[options.findIndex((o) => o.origId === id)];
        const selected = state.selected.has(id);
        option.classList.toggle("picked", selected);
        option.setAttribute("aria-pressed", String(selected));
        submit.disabled = !state.selected.size;
      });
      box.replaceChildren(list);
      if (reveal) {
        if (state.graded && q.kind === "choice") {
          const { correct } = judgeChoiceQuestion(q, picks);
          box.append(el("strong", correct ? "right" : "wrong", correct ? "自测正确" : "自测错误"));
        }
        box.append(explanation(q, options));
        if (!revealAll) box.append(button("重新自测", () => {
          state.selected.clear();
          state.reveal = state.graded = false;
          tests.delete(key);
          render2();
          box.querySelector("button")?.focus({ preventScroll: true });
        }, "link"));
        return;
      }
      const submit = q.mode === "multiple" ? button("确认提交", () => show(true), "primary", !picks.length) : button("查看答案与解析", () => show(false), "link");
      box.append(row(submit));
    }
    render2();
    return box;
  }
  function stageSheet(app2, questions, template) {
    const sheet = document.createDocumentFragment();
    sheet.append(el("h1", "", `错题练习 · ${questions.length} 题`));
    const key = el("section", "answer-key", el("h1", "", "答案与解析"));
    questions.forEach((q, index) => {
      const article = el("article", "", stem(q, index + 1), choices2(q, displayOptions(q), [], false));
      if (template === "with_explanations") {
        article.append(explanation(q));
        const note = app2.stats[keyOf(q)].note;
        if (note) article.append(el("h3", "", "个人笔记"), rich(note));
      } else {
        article.append(el("div", `answer-lines ${q.kind}`));
        if (template === "answer_key_end") key.append(el("article", "", el("h2", "", `第 ${index + 1} 题`), explanation(q)));
      }
      sheet.append(article);
    });
    if (template === "answer_key_end") sheet.append(key);
    return sheet;
  }
  var activePrint;
  async function printSheet(app2, questions, template, signal) {
    if (signal.aborted || !questions.length) return;
    if (activePrint) {
      toast("正在准备打印，请稍候。");
      return;
    }
    const target = document.getElementById("print-sheet");
    const job = activePrint = /* @__PURE__ */ Symbol();
    function cleanup() {
      if (activePrint !== job) return;
      activePrint = void 0;
      signal.removeEventListener("abort", cleanup);
      window.removeEventListener("pagehide", cleanup);
      window.removeEventListener("afterprint", cleanup);
      document.body.classList.remove("pq-printing");
      target.replaceChildren();
      target.className = "";
    }
    signal.addEventListener("abort", cleanup, { once: true });
    window.addEventListener("pagehide", cleanup, { once: true });
    try {
      const sheet = stageSheet(app2, questions, template);
      const images = [...sheet.querySelectorAll("img")];
      const decoded = await Promise.allSettled(images.map(async (img) => {
        img.loading = "eager";
        await img.decode();
      }));
      if (activePrint !== job) return;
      const failed = decoded.filter((result) => result.status === "rejected").length;
      if (failed && !await confirmDialog("部分配图加载失败", `${failed} 张配图可能无法打印。仍要继续打印吗？`)) return;
      if (activePrint !== job) return;
      await document.fonts.ready;
      if (activePrint !== job) return;
      target.className = template;
      target.replaceChildren(sheet);
      target.querySelectorAll("details.exp-pitfall-toggle, details.exp-detail-toggle").forEach((item) => {
        item.open = true;
      });
      document.body.classList.add("pq-printing");
      window.addEventListener("afterprint", cleanup, { once: true });
      window.print();
    } catch (error) {
      if (activePrint === job) toast(`打印失败：${error}`);
    } finally {
      cleanup();
    }
  }
  async function wrongbookView(app2, root2, signal) {
    signal.addEventListener("abort", () => flushNoteDrafts(app2), { once: true });
    const subjectIds = new Set(app2.subjectBankIds());
    if (!subjectIds.size) {
      root2.append(emptySubject(app2));
      return;
    }
    const keys = [];
    const ids = /* @__PURE__ */ new Set();
    for (const key in app2.stats) {
      if (!app2.stats[key].inWrongBook || isOrphanKey(key)) continue;
      const id = parseQuestionKey(key)?.bankId;
      if (!id || !subjectIds.has(id)) continue;
      keys.push(key);
      ids.add(id);
    }
    const banks = await app2.ensureBanksLoaded([...ids]);
    if (signal.aborted) return;
    const pool = banks.flatMap((b) => b.questions.filter((q) => app2.stats[keyOf(q)]?.inWrongBook));
    const { prefs } = app2;
    const selected = /* @__PURE__ */ new Set();
    const tests = /* @__PURE__ */ new Map();
    const checks = /* @__PURE__ */ new Map();
    const filters2 = el("div", "row filters");
    const results = el("div", "stack");
    const actions = el("div", "row");
    const drill = el("div", "between");
    let page = 1;
    let keyword = "", bank = "", kind = "", reason = "", order = "recent", scope = "choice";
    const record2 = (q) => app2.stats[keyOf(q)];
    let matches2 = [];
    let drills = [];
    const edited = /* @__PURE__ */ new Set();
    const query = search("搜索题干、选项、解析或笔记", 180, (v) => {
      keyword = v;
      resetFilters();
    });
    signal.addEventListener("abort", query.cancel, { once: true });
    function filter() {
      if (!query.flush()) resetFilters();
    }
    function resetFilters() {
      page = 1;
      selected.clear();
      render2();
    }
    function refreshActions() {
      if (query.flush()) return;
      if (!edited.size) return;
      flushNoteDrafts(app2);
      if (keyword) {
        for (const q of edited) {
          if (!matchesKeyword(q, keyword, record2(q).note)) return render2();
        }
      }
      edited.clear();
    }
    const startDrill = button("", () => {
      refreshActions();
      if (drills.length) app2.drill(drills, "错题抽练", "random", prefs.wbDrillTier || "all");
    }, "primary");
    function updateDrill() {
      drills = scope ? matches2.filter((q) => q.kind === scope) : matches2;
      startDrill.textContent = `开始错题抽练（${drills.length} 题可用）`;
      startDrill.disabled = !drills.length;
    }
    const drillScope = select("抽练范围", [["choice", "不含证明题"], ["proof", "专练证明题"], ["", "全部混合"]], scope, (v) => {
      scope = v;
      refreshActions();
      updateDrill();
    });
    drill.append(row(
      el("strong", "", "错题抽练"),
      drillScope,
      select("抽练题量", [5, 10, 20, 30, 50, 0].map((n) => [String(n), n ? `${n} 题` : "全部"]), String(prefs.wbDrillTier), (v) => {
        prefs.wbDrillTier = Number(v);
        void app2.savePrefs();
      })
    ), startDrill);
    const batch = button("", async () => {
      refreshActions();
      const keys2 = [...selected];
      if (!keys2.length || !await confirmDialog("批量移除？", `将从错题本移除所选 ${keys2.length} 题，保留笔记和作答历史。`)) return;
      if (signal.aborted) return;
      app2.removeWrong(keys2, false);
      for (const key of keys2) selected.delete(key);
      render2();
    });
    const selectAll = button("", () => {
      refreshActions();
      if (selected.size === matches2.length) selected.clear();
      else for (const q of matches2) selected.add(keyOf(q));
      for (const [key, input] of checks) input.checked = selected.has(key);
      updateSelection();
    });
    function updateSelection() {
      batch.textContent = `批量移除（${selected.size}）`;
      batch.disabled = !selected.size;
      selectAll.textContent = selected.size && selected.size === matches2.length ? "取消全选" : "全选筛选结果";
      selectAll.disabled = !matches2.length;
    }
    const count2 = muted("");
    const reveal = button("", () => {
      prefs.wbRevealAll = !prefs.wbRevealAll;
      void app2.savePrefs();
      if (!query.flush()) render2();
    });
    const print = button("打印 / 导出 PDF", () => {
      refreshActions();
      const questions = matches2;
      if (questions.length) printModal((template) => printSheet(app2, questions, template, signal));
    });
    const clear = button("清空错题本", async () => {
      refreshActions();
      if (!await confirmDialog("清空当前学科错题本？", "包括当前学科未显示的错题。保留笔记和作答历史，清空不可撤销。")) return;
      if (signal.aborted) return;
      app2.removeWrong(keys.filter((key) => app2.stats[key].inWrongBook), false);
      selected.clear();
      render2();
    }, "danger");
    actions.append(count2, reveal, print, selectAll, batch, clear);
    function render2() {
      flushNoteDrafts(app2);
      edited.clear();
      drillScope.value = scope;
      matches2 = pool.filter((q) => record2(q).inWrongBook && (!bank || q.bankId === bank) && (!kind || q.kind === kind) && (!reason || record2(q).wrongReason === reason) && matchesKeyword(q, keyword, record2(q).note));
      if (order === "recent") matches2.sort((a, b) => record2(b).addedAt - record2(a).addedAt);
      if (order === "wrong") matches2.sort((a, b) => record2(b).totalWrong - record2(a).totalWrong);
      const pages = Math.ceil(matches2.length / pageSize2);
      page = Math.min(page, pages || 1);
      const start = (page - 1) * pageSize2;
      if (selected.size) {
        const matching = /* @__PURE__ */ new Set();
        for (const q of matches2) matching.add(keyOf(q));
        for (const key of selected) if (!matching.has(key)) selected.delete(key);
      }
      updateDrill();
      updateSelection();
      count2.textContent = `筛选到 ${matches2.length} 题`;
      reveal.textContent = prefs.wbRevealAll ? "切换遮罩自测" : "展开全部答案";
      print.disabled = !matches2.length;
      clear.disabled = !keys.some((key) => app2.stats[key].inWrongBook);
      checks.clear();
      results.replaceChildren();
      if (!matches2.length) results.append(el("div", "panel empty", "当前没有符合条件的错题。"));
      matches2.slice(start, start + pageSize2).forEach((q, i) => {
        const rec = record2(q);
        const key = keyOf(q);
        const check = toggle("选择", selected.has(key), (checked) => {
          refreshActions();
          if (!checks.has(key)) return;
          if (checked) selected.add(key);
          else selected.delete(key);
          checks.get(key).checked = checked;
          updateSelection();
        });
        checks.set(key, check.querySelector("input"));
        const favorite = chip(rec.isFavorite ? "★ 已收藏" : "☆ 收藏", rec.isFavorite, () => {
          const active = app2.toggleFavorite(q);
          favorite.textContent = active ? "★ 已收藏" : "☆ 收藏";
          favorite.setAttribute("aria-pressed", String(active));
        });
        favorite.classList.add("favorite");
        function remove(master) {
          refreshActions();
          if (!checks.has(key)) return;
          if (master) app2.toggleMastered(q);
          else app2.removeWrong([key]);
          render2();
          const inputs = results.querySelectorAll("input");
          (inputs[Math.min(i, inputs.length - 1)] ?? query).focus();
        }
        results.append(el(
          "article",
          "panel stack",
          el(
            "div",
            "between",
            row(
              check,
              muted(`${q.bankTitle} · ${q.id} · ${rec.wrongReason === "manual" ? "手动" : "自动"}入本 · 错 ${rec.totalWrong} 次`),
              el("span", "pill", `再连对 ${2 - rec.wbRightStreak} 次毕业`)
            ),
            row(
              favorite,
              button("✓ 标为已掌握", () => remove(true), "chip"),
              button("移出错题本", () => remove(false), "link danger")
            )
          ),
          stem(q, start + i + 1),
          selfTest(q, prefs.wbRevealAll, tests),
          noteEditor(app2, q, () => edited.add(q))
        ));
      });
      results.append(pager(page, pages, (next) => {
        if (query.flush()) return;
        page = next;
        render2();
        results.querySelector("input")?.focus({ preventScroll: true });
        root2.scrollIntoView();
      }));
    }
    filters2.append(
      query,
      select("题库", [["", "全部题库"], ...banks.map((b) => [b.bankId, b.title])], bank, (v) => {
        bank = v;
        filter();
      }),
      select("题型", [["", "全部题型"], ["choice", "选择题"], ["proof", "证明题"]], kind, (v) => {
        kind = v;
        scope = v;
        filter();
      }),
      select("入本原因", [["", "全部原因"], ["auto", "自动入本"], ["manual", "手动入本"]], reason, (v) => {
        reason = v;
        filter();
      }),
      select("排序", [["recent", "最近加入"], ["wrong", "错误最多"], ["original", "原卷顺序"]], order, (v) => {
        order = v;
        filter();
      })
    );
    root2.append(el("h1", "", "错题本"), el("section", "panel stack", drill, muted("遮罩自测不更新记录。进入错题抽练，连续答对两次即可毕业。"), filters2, actions), results);
    if (keys.length > pool.length) filters2.before(muted(`${keys.length - pool.length} 道错题缺少对应题库或题号，请检查题库。`));
    render2();
  }

  // src/main.ts
  var initialUrlToken = takeUrlLocalToken();
  var root = document.getElementById("app");
  var brand = document.querySelector("#brand");
  var subject = document.querySelector("#header-subject");
  var data = document.querySelector("#data");
  var font = document.querySelector("#font");
  var theme = document.querySelector("#theme");
  var nav = document.querySelectorAll("header nav button");
  var warning2 = document.getElementById("warning");
  var header = document.querySelector("header");
  var app = new AppState(render, updateHeader, { urlToken: initialUrlToken });
  var screen;
  var backendLabels = { indexeddb: "IndexedDB", localstorage: "localStorage", memory: "仅内存", "local-file": "本地硬盘 JSON" };
  var protocolLabels = { file: "本地文件 (file://)", http: "HTTP", https: "HTTPS", other: "未知环境" };
  var statusLabels = { persistent: "正常", degraded: "已降级，写入可能失败", corrupt: "存档损坏（只读保护）" };
  function timeLabel(timestamp) {
    return timestamp ? new Date(timestamp).toLocaleTimeString() : "尚未保存";
  }
  function updateWarning() {
    const health = app.storage.health;
    const degraded = health.status !== "persistent" || health.backend === "memory";
    const file = health.protocol === "file";
    warning2.hidden = !degraded && !file;
    if (warning2.hidden) {
      warning2.replaceChildren();
      return;
    }
    if (health.backend === "local-file") {
      const corrupt = health.status === "corrupt";
      const reason = health.localErrorReason;
      const text2 = corrupt ? LOCAL_FILE_MESSAGES.corrupt : health.lastError?.trim() || LOCAL_FILE_MESSAGES.disconnected;
      const exportButton2 = button(corrupt ? "导出备份" : "紧急导出备份", () => {
        void downloadBackup(app).then(() => toast("备份已导出"), (error) => toast(String(error)));
      }, corrupt ? "primary" : "danger");
      if (corrupt) {
        warning2.replaceChildren(el("span", "", `本地硬盘存储警告：${text2}`), exportButton2);
        return;
      }
      if (reason === "revision_conflict") {
        const reloadButton = button("刷新加载硬盘最新进度", () => {
          globalThis.location?.reload();
        }, "primary");
        warning2.replaceChildren(el("span", "", `本地硬盘存储警告：${text2}`), reloadButton, exportButton2);
        return;
      }
      if (reason === "unauthorized") {
        warning2.replaceChildren(el("span", "", `本地硬盘存储警告：${text2}`), exportButton2);
        return;
      }
      if (reason === "disconnected") {
        const retryButton = button("重试连接", () => {
          void app.retryLocalStorage();
        });
        warning2.replaceChildren(el("span", "", `本地硬盘存储警告：${text2}`), retryButton, exportButton2);
        return;
      }
      warning2.replaceChildren(el("span", "", `本地硬盘存储警告：${text2}`), exportButton2);
      return;
    }
    const text = degraded ? `存储警告：${statusLabels[health.status]} · 后端：${backendLabels[health.backend]} · 环境：${protocolLabels[health.protocol]} · 最近成功保存：${timeLabel(health.lastSavedAt)}。未保存的进度仍在本页内存中，请先导出备份。` : `本地文件模式：记录由浏览器管理，不保证移动到其他目录、浏览器或清理站点数据后仍保留。后端：${backendLabels[health.backend]} · 最近成功保存：${timeLabel(health.lastSavedAt)} · 建议定期导出备份。`;
    const exportButton = button(degraded ? "紧急导出备份" : "导出备份", () => {
      void downloadBackup(app).then(() => toast("备份已导出"), (error) => toast(String(error)));
    }, degraded ? "danger" : "link");
    warning2.replaceChildren(el("span", "", text), exportButton);
  }
  function updateHeader() {
    const { prefs, view, session: session2 } = app;
    document.documentElement.dataset.theme = prefs.theme;
    document.documentElement.dataset.font = prefs.fontSize;
    theme.textContent = { light: "亮色", warm: "暖纸", dark: "夜间" }[prefs.theme];
    font.textContent = `字号 · ${{ sm: "小", md: "标准", lg: "大" }[prefs.fontSize]}`;
    updateWarning();
    const sessionView = view === "quiz" || view === "review" || view === "summary";
    const scope = new Set(sessionView && session2 ? session2.config.bankIds : app.subjectBankIds());
    let wrong = 0;
    for (const key in app.stats) {
      if (app.stats[key].inWrongBook && scope.has(parseQuestionKey(key)?.bankId ?? "") && !isOrphanKey(key)) wrong++;
    }
    document.getElementById("wrong-count").textContent = String(wrong);
    const exam = view === "quiz" && session2?.mode === "exam";
    brand.disabled = data.disabled = exam;
    subject.hidden = !(view === "browse" || view === "wrongbook");
    subject.disabled = subject.hidden;
    for (const link of nav) {
      const active = link.id === view || link.id === "quiz" && (view === "summary" || view === "review");
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
      if (link.id === "quiz") {
        link.hidden = !session2 && !app.savedSession;
        link.textContent = session2?.finished ? "本轮报告" : view === "quiz" ? "正在答题" : app.savedSession?.submittedAt !== void 0 ? "继续自评" : "继续本轮";
      }
      link.disabled = exam || active && view !== "review";
    }
  }
  function render() {
    flushNoteDrafts(app);
    screen?.abort();
    screen = new AbortController();
    const { signal } = screen;
    updateHeader();
    if (!subject.hidden) {
      subject.replaceChildren(...subjectChoices(app).map(({ name, label, reserved }) => new Option(label + (reserved ? " (待导入)" : ""), name)));
      subject.value = app.currentSubject;
    }
    root.replaceChildren();
    root.dataset.view = app.view;
    switch (app.view) {
      case "home":
        return homeView(app, root);
      case "summary":
        return summaryView(app, root);
      case "quiz":
      case "review":
        return quizView(app, root, signal);
      case "wrongbook":
      case "browse": {
        const pending = el("p", "muted", "正在载入题目…");
        root.append(pending);
        const view = app.view === "browse" ? browseView : wrongbookView;
        void view(app, root, signal).then(() => pending.remove(), (error) => {
          if (!signal.aborted) root.replaceChildren(el("p", "danger", String(error)), button("重新载入", render));
        });
      }
    }
  }
  function saveRaw(data2) {
    const link = el("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data2, null, 2)], { type: "application/json" }));
    link.download = "pocket-quiz-raw-storage.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1e3);
  }
  window.addEventListener("unhandledrejection", (event) => toast(String(event.reason)));
  window.addEventListener("pagehide", () => {
    flushNoteDrafts(app);
    if (!header.inert) void app.saveSession();
  });
  app.storage.onHealthChange(() => {
    if (!header.inert) updateHeader();
  });
  header.inert = true;
  void app.init().then(() => {
    header.inert = false;
    brand.onclick = () => app.go("home");
    subject.onchange = () => switchSubject(app, subject.value);
    for (const view of ["home", "browse", "wrongbook"]) document.getElementById(view).onclick = () => app.go(view);
    document.getElementById("quiz").onclick = () => app.session?.finished ? app.go("summary") : void app.resume();
    data.onclick = () => dataModal(app);
    theme.onclick = () => {
      app.prefs.theme = { light: "warm", warm: "dark", dark: "light" }[app.prefs.theme];
      void app.savePrefs();
    };
    font.onclick = () => {
      app.prefs.fontSize = { sm: "md", md: "lg", lg: "sm" }[app.prefs.fontSize];
      void app.savePrefs();
    };
    updateHeader();
  }, (error) => {
    header.inert = false;
    updateHeader();
    root.replaceChildren(el("p", "danger", `题库打开失败：${error}`));
    if (app.storage.health.status === "corrupt") {
      root.append(button("导出原始存档以便检查或恢复", async () => {
        try {
          saveRaw(await app.exportRawArchive());
        } catch (reason) {
          toast(String(reason));
        }
      }, "primary"));
    }
  });
})();
