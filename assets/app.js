/**
 * 便携式本地题库随机抽题与错题本系统 — 核心前端引擎
 * 完整支持：
 * 1. 免服务器 file:// 双击即用（读取 banks/_catalog.js + IndexedDB 网页增量导入双通道）
 * 2. 自适应固定档位随机抽题（5 / 10 / 20 / 30 / 50 / 全部 N 题）
 * 3. 证明题默认抽题隔离（必须显式选择「专练证明题」或「全题型混合」才抽出）
 * 4. 证明题直接选「会做 / 不会做」-> 均展开完整证明 -> 选「会做」须对照得分点二次确认对错
 * 5. 选择题即点即判（多选漏选/错选精细区分）+ 手动点「不会做」看答案
 * 6. 累计 2 次未掌握自动进错题本 + 做题时手动加入/移出 + 错题本单删(带4秒撤回)/批删/清空
 */
(function () {
  'use strict';

  var STORAGE_KEY_STATS = 'portable_quiz_stats_v1';
  var STORAGE_KEY_PREFS = 'portable_quiz_prefs_v1';
  var IDB_NAME = 'PortableQuizExtraBanksDB';
  var IDB_STORE = 'extra_banks';
  var FIXED_TIERS = [5, 10, 20, 30, 50];

  var state = {
    storageOk: true,
    banks: [],               // [{ bankId, title, description, fileName, source, questions }]
    questionMap: {},         // compositeKey (bankId::qId) -> normalizedQuestion
    stats: {},               // compositeKey -> { attempts, rightCount, wrongStreak, totalWrong, inWrongBook, wrongReason, addedAt, note }
    prefs: {
      theme: 'light',        // 'light' | 'warm' | 'dark'
      fontSize: 'md',        // 'sm' | 'md' | 'lg'
      selectedBankIds: null, // null means select all on first boot
      proofMode: 'no_proof', // 'no_proof' (default!) | 'only_proof' | 'mixed'
      selectedScopedCats: ['all'], // ['all'] or [makeKey(bankId, category), ...] 按题库作用域隔离防重名！
      selectedOriginTypes: ['all'],
      selectedTier: 10,      // number or 'all'
      smartWeight: true,
      shuffleOptions: false,
      autoNext: true,
      wbRevealAll: false,
      wbDrillTier: 10
    },
    session: null,           // 当前答题轮次状态
    lastSessionConfig: null, // 用于“按原配置再抽一轮”
    wbBatchMode: false,
    wbSelectedKeys: {},
    wbLocalReveal: {},       // 错题本遮罩模式下单题展开/试做状态
    undoTimer: null,
    autoNextTimer: null,
    confirmCallback: null
  };

  /* ========================================================================
     工具与 JSON 公式反斜杠容错解析器
     ======================================================================== */
  function makeKey(bankId, qId) {
    return encodeURIComponent(String(bankId)) + '::' + encodeURIComponent(String(qId));
  }

  function isSafeKey(k) {
    return k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
  }

  function checkLocalStorageAvailable() {
    try {
      var testKey = '__pq_test__';
      window.localStorage.setItem(testKey, '1');
      window.localStorage.removeItem(testKey);
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadPersistedData() {
    state.storageOk = checkLocalStorageAvailable();
    if (!state.storageOk) {
      document.getElementById('storageWarningBanner').style.display = 'block';
      return;
    }
    try {
      var rawStats = window.localStorage.getItem(STORAGE_KEY_STATS);
      if (rawStats) {
        var parsedStats = JSON.parse(rawStats);
        if (parsedStats && typeof parsedStats === 'object') state.stats = parsedStats;
      }
      var rawPrefs = window.localStorage.getItem(STORAGE_KEY_PREFS);
      if (rawPrefs) {
        var parsedPrefs = JSON.parse(rawPrefs);
        if (parsedPrefs && typeof parsedPrefs === 'object') {
          for (var k in parsedPrefs) {
            if (Object.prototype.hasOwnProperty.call(state.prefs, k)) {
              state.prefs[k] = parsedPrefs[k];
            }
          }
        }
      }
    } catch (e) {
      // 忽略损坏的旧缓存
    }
    // 每次重新打开页面时，按用户要求：默认不抽证明题
    state.prefs.proofMode = 'no_proof';
  }

  function saveStats() {
    if (!state.storageOk) return;
    try {
      window.localStorage.setItem(STORAGE_KEY_STATS, JSON.stringify(state.stats));
    } catch (e) {}
  }

  function savePrefs() {
    if (!state.storageOk) return;
    try {
      window.localStorage.setItem(STORAGE_KEY_PREFS, JSON.stringify(state.prefs));
    } catch (e) {}
  }

  function getRecord(key) {
    if (!state.stats[key]) {
      state.stats[key] = {
        attempts: 0,
        rightCount: 0,
        wrongStreak: 0,   // 距离上次移出错题本以来的累计未掌握次数（满2次自动入本）
        totalWrong: 0,
        inWrongBook: false,
        wrongReason: '',  // 'auto' | 'manual'
        addedAt: 0,
        note: ''
      };
    }
    return state.stats[key];
  }

  /**
   * 容错解析 AI 生成的题库 JSON（自动修复字符串内未双写的 LaTeX 反斜杠如 \frac, \alpha, \sin）
   */
  function parseBankJsonSafely(rawText) {
    var cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
    var hasControlArtifact = false;
    try {
      var direct = JSON.parse(cleaned);
      // 检查是否因 \frac、\beta 或 \times/\tan 未双写导致产生了 \f (0x0C)、\b (0x08) 或 \t (0x09) 控制字符
      var checkStr = JSON.stringify(direct);
      if (checkStr.indexOf('\\f') === -1 && checkStr.indexOf('\\b') === -1 && checkStr.indexOf('\\t') === -1) {
        return direct;
      }
      hasControlArtifact = true;
    } catch (err) {
      hasControlArtifact = true;
    }

    if (hasControlArtifact) {
      var repaired = repairLatexEscapesInJson(cleaned);
      return JSON.parse(repaired);
    }
    return JSON.parse(cleaned);
  }

  function repairLatexEscapesInJson(jsonStr) {
    var out = [];
    var inStr = false;
    var i = 0;
    var n = jsonStr.length;

    while (i < n) {
      var ch = jsonStr[i];
      if (!inStr) {
        if (ch === '"') inStr = true;
        out.push(ch);
        i++;
        continue;
      }
      if (ch === '"') {
        inStr = false;
        out.push(ch);
        i++;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= n) {
          out.push('\\\\');
          i++;
          continue;
        }
        var next = jsonStr[i + 1];
        if (next === '"' || next === '\\' || next === '/') {
          out.push('\\', next);
          i += 2;
          continue;
        }
        if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(jsonStr.slice(i + 2, i + 6))) {
          out.push(jsonStr.slice(i, i + 6));
          i += 6;
          continue;
        }
        // 判断 \f \b \t \r \n 后面是否紧跟英文字母构成常见 LaTeX 命令（如 \frac, \beta, \times, \to, \tan, \right, \neq, \nabla）
        var tail = jsonStr.slice(i + 1, i + 12);
        var isLatexCmd = /^(frac|forall|beta|binom|begin|bar|mathbf|bmod|times|theta|vartheta|tau|text|textrm|textbf|tan|tanh|tfrac|triangle|therefore|to(?![a-zA-Z])|rightarrow|right|rho|varrho|neq|ne(?![a-zA-Z])|nabla|notin|nu(?![a-zA-Z])|neg|nexists|nsubseteq|nolimits)/.test(tail);
        if (isLatexCmd) {
          out.push('\\\\');
          i++;
          continue;
        }
        if (next === 'n' || next === 'r' || next === 't') {
          out.push('\\', next);
          i += 2;
          continue;
        }
        // 其余非法单反斜杠（如 \alpha, \sin, \lim, \int, \sqrt, \, 等）全部补成双反斜杠
        out.push('\\\\');
        i++;
        continue;
      }
      if (ch === '\n') {
        out.push('\\n');
        i++;
        continue;
      }
      if (ch === '\r') {
        i++;
        continue;
      }
      out.push(ch);
      i++;
    }
    return out.join('');
  }

  function shortHash(str) {
    var h = 2166136261;
    var s = String(str || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  /**
   * 校验并标准化题库对象（支持自动提取子目录科目分组与防重名 bankId 消歧）
   */
  function normalizeAndValidateBank(rawBank, fileName, sourceType, forcedBankId) {
    if (!rawBank || typeof rawBank !== 'object' || !Array.isArray(rawBank.questions)) {
      throw new Error('文件 [' + fileName + '] 缺少顶层 questions 数组');
    }
    var cleanRelPath = String(fileName || '').replace(/\\/g, '/');
    var baseFileLabel = cleanRelPath.split('/').pop().replace(/\.json$/i, '');
    var folderParts = cleanRelPath.split('/');
    var inferredSubject = folderParts.length > 1 ? folderParts[0].trim() : '';

    var bankId = String(forcedBankId || rawBank.bankId || baseFileLabel).trim();
    if (!bankId) bankId = 'bank-' + shortHash(cleanRelPath || Math.random());
    var subject = String(rawBank.subject || inferredSubject || '').trim();
    var title = String(rawBank.title || baseFileLabel).trim();
    var description = String(rawBank.description || '').trim();

    var normalizedQuestions = [];
    var seenIds = Object.create(null);

    for (var i = 0; i < rawBank.questions.length; i++) {
      var q = rawBank.questions[i];
      if (!q || typeof q !== 'object') continue;
      var qId = String(q.id || ('Q' + String(i + 1).padStart(3, '0'))).trim();
      var suffix = 2;
      var baseQId = qId;
      while (seenIds[qId]) {
        qId = baseQId + '_' + suffix++;
      }
      seenIds[qId] = true;

      var stem = String(q.stem || q.question || '').trim();
      if (!stem) {
        throw new Error('题库 [' + title + '] 第 ' + (i + 1) + ' 题 (' + qId + ') 题干为空');
      }

      var kind = q.kind === 'proof' ? 'proof' : 'choice';
      var originType = String(q.originType || (kind === 'proof' ? '证明题' : '选择题')).trim();
      var category = String(q.category || '默认章节').trim();
      var sourceRef = String(q.sourceRef || '').trim();
      var tags = Array.isArray(q.tags) ? q.tags.map(String) : [];
      var key = makeKey(bankId, qId);

      if (kind === 'proof') {
        var keyIdea = String(q.keyIdea || '').trim();
        var proofSteps = Array.isArray(q.proofSteps)
          ? q.proofSteps.map(String)
          : (q.solution ? String(q.solution).split('\n').filter(Boolean) : []);
        var checkPoints = Array.isArray(q.checkPoints)
          ? q.checkPoints.map(String)
          : (Array.isArray(q.rubric) ? q.rubric.map(String) : []);

        normalizedQuestions.push({
          key: key,
          bankId: bankId,
          bankTitle: title,
          id: qId,
          orderIndex: i,
          kind: 'proof',
          mode: 'proof',
          originType: '证明题',
          category: category,
          tags: tags,
          sourceRef: sourceRef,
          stem: stem,
          keyIdea: keyIdea,
          proofSteps: proofSteps,
          checkPoints: checkPoints
        });
      } else {
        var rawOpts = q.options || [];
        var options = [];
        var letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
        if (Array.isArray(rawOpts)) {
          for (var oi = 0; oi < rawOpts.length; oi++) {
            var item = rawOpts[oi];
            if (item && typeof item === 'object') {
              options.push({
                id: String(item.id || item.key || letters[oi] || (oi + 1)).trim().toUpperCase(),
                text: String(item.text !== undefined ? item.text : '').trim()
              });
            } else {
              options.push({
                id: letters[oi] || String(oi + 1),
                text: String(item).trim()
              });
            }
          }
        } else if (rawOpts && typeof rawOpts === 'object') {
          var oKeys = Object.keys(rawOpts);
          for (var ok = 0; ok < oKeys.length; ok++) {
            options.push({
              id: String(oKeys[ok]).trim().toUpperCase(),
              text: String(rawOpts[oKeys[ok]]).trim()
            });
          }
        }

        if (options.length < 2) {
          throw new Error('题库 [' + title + '] 题目 ' + qId + ' 选项不足 2 个');
        }

        var rawAns = q.correctOptionIds || q.answer || [];
        var correctIds = [];
        if (Array.isArray(rawAns)) {
          correctIds = rawAns.map(function (x) { return String(x).trim().toUpperCase(); }).filter(Boolean);
        } else if (typeof rawAns === 'string') {
          correctIds = rawAns.toUpperCase().replace(/[^A-Z0-9]/g, '').split('');
        }

        var optIdSet = Object.create(null);
        for (var m = 0; m < options.length; m++) {
          if (optIdSet[options[m].id]) {
            throw new Error('题库 [' + title + '] 题目 ' + qId + ' 存在重复选项 ID: ' + options[m].id);
          }
          optIdSet[options[m].id] = true;
        }
        var dedupCorrect = [];
        var seenAns = Object.create(null);
        for (var ci = 0; ci < correctIds.length; ci++) {
          var cid = correctIds[ci];
          if (!optIdSet[cid]) {
            throw new Error('题库 [' + title + '] 题目 ' + qId + ' 正确答案引用了不存在的选项: ' + cid);
          }
          if (!seenAns[cid]) {
            seenAns[cid] = true;
            dedupCorrect.push(cid);
          }
        }
        correctIds = dedupCorrect;
        if (correctIds.length === 0) {
          throw new Error('题库 [' + title + '] 题目 ' + qId + ' 正确答案为空');
        }

        var mode = (q.mode === 'multiple' || correctIds.length > 1) ? 'multiple' : 'single';
        normalizedQuestions.push({
          key: key,
          bankId: bankId,
          bankTitle: title,
          id: qId,
          orderIndex: i,
          kind: 'choice',
          mode: mode,
          originType: originType,
          category: category,
          tags: tags,
          sourceRef: sourceRef,
          stem: stem,
          options: options,
          correctOptionIds: correctIds,
          explanation: String(q.explanation || '').trim()
        });
      }
    }

    return {
      bankId: bankId,
      bankVersion: String(rawBank.bankVersion || '1.0.0'),
      subject: subject,
      baseTitle: title,
      title: title,
      description: description,
      fileName: cleanRelPath || fileName,
      source: sourceType || 'catalog',
      rawObject: rawBank,
      questions: normalizedQuestions
    };
  }

  /* ========================================================================
     IndexedDB 增量题库持久化（支持网页端直接拖入新 JSON 题库免跑脚本）
     ======================================================================== */
  function openExtraBanksDB(callback) {
    if (!window.indexedDB) {
      callback(null);
      return;
    }
    try {
      var req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'bankId' });
        }
      };
      req.onsuccess = function (e) { callback(e.target.result); };
      req.onerror = function () { callback(null); };
    } catch (e) {
      callback(null);
    }
  }

  function loadExtraBanksFromIDB(done) {
    openExtraBanksDB(function (db) {
      if (!db) { done([]); return; }
      try {
        var tx = db.transaction(IDB_STORE, 'readonly');
        var store = tx.objectStore(IDB_STORE);
        var getAllReq = store.getAll();
        getAllReq.onsuccess = function () { done(getAllReq.result || []); };
        getAllReq.onerror = function () { done([]); };
      } catch (e) {
        done([]);
      }
    });
  }

  function saveExtraBankToIDB(record, done) {
    openExtraBanksDB(function (db) {
      if (!db) { if (done) done(false); return; }
      try {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = function () { if (done) done(true); };
        tx.onerror = function () { if (done) done(false); };
      } catch (e) {
        if (done) done(false);
      }
    });
  }

  function clearExtraBanksInIDB(done) {
    openExtraBanksDB(function (db) {
      if (!db) { if (done) done(); return; }
      try {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = function () { if (done) done(); };
      } catch (e) {
        if (done) done();
      }
    });
  }

  /* ========================================================================
     注册合并全部题库与初始化索引
     ======================================================================== */
  function disambiguateDuplicateBankTitles(banksList) {
    var titleCounts = Object.create(null);
    for (var i = 0; i < banksList.length; i++) {
      var bt = banksList[i].baseTitle || banksList[i].title;
      titleCounts[bt] = (titleCounts[bt] || 0) + 1;
    }
    for (var j = 0; j < banksList.length; j++) {
      var b = banksList[j];
      var base = b.baseTitle || b.title;
      if (titleCounts[base] > 1) {
        var shortFile = String(b.fileName || b.bankId).replace(/\.json$/i, '');
        b.title = base + ' [' + shortFile + ']';
        for (var q = 0; q < b.questions.length; q++) {
          b.questions[q].bankTitle = b.title;
        }
      } else {
        b.title = base;
        for (var q2 = 0; q2 < b.questions.length; q2++) {
          b.questions[q2].bankTitle = b.title;
        }
      }
    }
  }

  function rebuildQuestionRegistry(catalogEntries, idbEntries) {
    var bankMap = Object.create(null);
    var orderedIds = [];

    function upsert(entry, srcType) {
      try {
        var fName = String(entry.fileName || ((entry.bank && entry.bank.bankId) || 'bank') + '.json').replace(/\\/g, '/');
        var rawBankObj = entry.bank;
        var candidateId = String((rawBankObj && rawBankObj.bankId) || fName.replace(/\.json$/i, '')).trim();
        // 防撞车核心：如果两个不同文件名的新旧题库碰巧写了同一个 bankId，自动按文件名哈希消歧，绝不互相覆盖！
        if (bankMap[candidateId] && bankMap[candidateId].fileName !== fName) {
          candidateId = candidateId + '__' + shortHash(fName);
        }
        var norm = normalizeAndValidateBank(rawBankObj, fName, srcType, candidateId);
        if (!bankMap[norm.bankId]) {
          orderedIds.push(norm.bankId);
        }
        bankMap[norm.bankId] = norm;
      } catch (err) {
        showToast('⚠️ 题库加载跳过：' + err.message);
      }
    }

    for (var i = 0; i < catalogEntries.length; i++) {
      upsert(catalogEntries[i], 'catalog');
    }
    for (var j = 0; j < idbEntries.length; j++) {
      upsert(idbEntries[j], 'imported');
    }

    state.banks = orderedIds.map(function (id) { return bankMap[id]; });
    disambiguateDuplicateBankTitles(state.banks);
    state.questionMap = Object.create(null);
    for (var b = 0; b < state.banks.length; b++) {
      var qs = state.banks[b].questions;
      for (var q = 0; q < qs.length; q++) {
        state.questionMap[qs[q].key] = qs[q];
      }
    }

    // 校验已选题库 ID
    var validBankSet = {};
    for (var k = 0; k < state.banks.length; k++) validBankSet[state.banks[k].bankId] = true;

    if (!Array.isArray(state.prefs.selectedBankIds) || state.prefs.selectedBankIds.length === 0) {
      state.prefs.selectedBankIds = orderedIds.slice();
    } else {
      var kept = state.prefs.selectedBankIds.filter(function (id) { return !!validBankSet[id]; });
      state.prefs.selectedBankIds = kept.length > 0 ? kept : orderedIds.slice();
    }
  }

  /* ========================================================================
     顶栏、主题、字号与视图路由
     ======================================================================== */
  function applyAppearance() {
    document.documentElement.setAttribute('data-theme', state.prefs.theme);
    document.documentElement.setAttribute('data-font', state.prefs.fontSize);

    var themeBtn = document.getElementById('cycleThemeBtn');
    if (state.prefs.theme === 'light') themeBtn.textContent = '☀ 亮色';
    else if (state.prefs.theme === 'warm') themeBtn.textContent = '📜 暖纸护眼';
    else themeBtn.textContent = '🌙 夜间深色';

    var fontBtn = document.getElementById('cycleFontBtn');
    if (state.prefs.fontSize === 'sm') fontBtn.textContent = '字号: 紧凑';
    else if (state.prefs.fontSize === 'lg') fontBtn.textContent = '字号: 大字';
    else fontBtn.textContent = '字号: 标准';
  }

  function updateHeaderCounters() {
    var totalQ = 0;
    for (var i = 0; i < state.banks.length; i++) totalQ += state.banks[i].questions.length;
    var badge = document.getElementById('headerBankBadge');
    badge.textContent = state.banks.length + ' 套题库 · 共 ' + totalQ + ' 题';

    var wbCount = getAllWrongBookQuestions().length;
    var wbBadge = document.getElementById('wrongBookCountBadge');
    wbBadge.textContent = String(wbCount);
    if (wbCount > 0) wbBadge.classList.remove('zero');
    else wbBadge.classList.add('zero');
  }

  function switchView(viewId) {
    clearAutoNextTimer();
    var panels = document.querySelectorAll('.view-panel');
    for (var i = 0; i < panels.length; i++) {
      panels[i].classList.remove('active');
    }
    var target = document.getElementById(viewId);
    if (target) target.classList.add('active');

    document.getElementById('navHomeBtn').classList.toggle('active', viewId === 'view-home');
    document.getElementById('navQuizBtn').classList.toggle('active', viewId === 'view-quiz' || viewId === 'view-summary');
    document.getElementById('navWrongBookBtn').classList.toggle('active', viewId === 'view-wrongbook');

    if (viewId === 'view-home') {
      renderHomeView();
    } else if (viewId === 'view-wrongbook') {
      renderWrongBookView();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ========================================================================
     视图 1：随机抽题主页与自适应固定档位计算
     ======================================================================== */
  function getSelectedBanksQuestions() {
    var selMap = {};
    var ids = state.prefs.selectedBankIds || [];
    for (var i = 0; i < ids.length; i++) selMap[ids[i]] = true;

    var pool = [];
    for (var b = 0; b < state.banks.length; b++) {
      if (selMap[state.banks[b].bankId]) {
        pool = pool.concat(state.banks[b].questions);
      }
    }
    return pool;
  }

  function getFilteredDrawPool() {
    var basePool = getSelectedBanksQuestions();
    var mode = state.prefs.proofMode; // 'no_proof' | 'only_proof' | 'mixed'

    var afterProof = basePool.filter(function (q) {
      if (mode === 'no_proof') return q.kind !== 'proof';
      if (mode === 'only_proof') return q.kind === 'proof';
      return true;
    });

    // 按题库作用域隔离的知识章节过滤 (bankId::category)
    var selCats = state.prefs.selectedScopedCats || ['all'];
    var afterCat = afterProof;
    if (selCats.indexOf('all') === -1) {
      var catSet = Object.create(null);
      for (var ci = 0; ci < selCats.length; ci++) catSet[selCats[ci]] = true;
      afterCat = afterProof.filter(function (q) {
        return !!catSet[makeKey(q.bankId, q.category)];
      });
    }

    if (mode === 'only_proof') return afterCat;

    var selOrigins = state.prefs.selectedOriginTypes || ['all'];
    if (selOrigins.indexOf('all') !== -1) return afterCat;

    var originSet = Object.create(null);
    for (var i = 0; i < selOrigins.length; i++) originSet[selOrigins[i]] = true;
    return afterCat.filter(function (q) {
      if (q.kind === 'proof') return true;
      return !!originSet[q.originType];
    });
  }

  /**
   * 根据可用总题数 N 计算自适应固定题量档位按钮列表
   */
  function computeAdaptiveTiers(availCount) {
    if (availCount <= 0) return [];
    if (availCount <= 5) {
      return [{ value: 'all', count: availCount, label: '全部 ' + availCount + ' 题' }];
    }
    var list = [];
    for (var i = 0; i < FIXED_TIERS.length; i++) {
      var t = FIXED_TIERS[i];
      if (t < availCount) {
        list.push({ value: t, count: t, label: t + ' 题' });
      } else if (t === availCount) {
        list.push({ value: t, count: t, label: t + ' 题' });
      }
    }
    var hasExactMatch = FIXED_TIERS.indexOf(availCount) !== -1;
    if (!hasExactMatch) {
      list.push({ value: 'all', count: availCount, label: '全部 ' + availCount + ' 题' });
    }
    return list;
  }

  function resolveSelectedTierCount(tiers, preferredVal) {
    if (tiers.length === 0) return { value: 0, count: 0 };
    if (preferredVal === 'all') {
      return tiers[tiers.length - 1];
    }
    for (var i = 0; i < tiers.length; i++) {
      if (tiers[i].value === preferredVal) return tiers[i];
    }
    // 若原选档位超出当前临时筛选可用题数，回退显示合适档位但不强行覆写用户原偏好
    for (var j = 0; j < tiers.length; j++) {
      if (tiers[j].value === 10) return tiers[j];
    }
    return tiers[tiers.length - 1];
  }

  function renderHomeView() {
    updateHeaderCounters();

    // 1. 掌握度概览（统计当前勾选的题库）
    var bankPool = getSelectedBanksQuestions();
    var unseen = 0, mastered = 0, shaky = 0, wrong = 0;
    for (var i = 0; i < bankPool.length; i++) {
      var rec = state.stats[bankPool[i].key];
      if (rec && rec.inWrongBook) {
        wrong++;
      } else if (!rec || rec.attempts === 0) {
        unseen++;
      } else if (rec.wrongStreak === 1) {
        shaky++;
      } else {
        mastered++;
      }
    }
    var total = bankPool.length;
    var practiced = total - unseen;
    var covPct = total > 0 ? Math.round((practiced / total) * 100) : 0;

    document.getElementById('coverageSummaryText').textContent =
      '已选范围共 ' + total + ' 题 · 已覆盖 ' + practiced + ' 题 (' + covPct + '%)';
    document.getElementById('statUnseenVal').textContent = String(unseen);
    document.getElementById('statMasteredVal').textContent = String(mastered);
    document.getElementById('statShakyVal').textContent = String(shaky);
    document.getElementById('statWrongVal').textContent = String(wrong);

    document.getElementById('barMastered').style.width = (total ? (mastered / total * 100) : 0) + '%';
    document.getElementById('barShaky').style.width = (total ? (shaky / total * 100) : 0) + '%';
    document.getElementById('barWrong').style.width = (total ? (wrong / total * 100) : 0) + '%';

    // 2. 渲染题库多选卡片（若存在多个不同科目 subject，自动按科目分组折叠展示！）
    var bankContainer = document.getElementById('bankCardsGrid');
    bankContainer.textContent = '';
    var selBankSet = Object.create(null);
    for (var sb = 0; sb < state.prefs.selectedBankIds.length; sb++) {
      selBankSet[state.prefs.selectedBankIds[sb]] = true;
    }

    var subjectGroups = [];
    var subjectMap = Object.create(null);
    for (var sg = 0; sg < state.banks.length; sg++) {
      var subjName = state.banks[sg].subject || '默认科目';
      if (!subjectMap[subjName]) {
        subjectMap[subjName] = [];
        subjectGroups.push({ subject: subjName, list: subjectMap[subjName] });
      }
      subjectMap[subjName].push(state.banks[sg]);
    }

    function createBankCardElement(bank) {
      var isSel = !!selBankSet[bank.bankId];
      var choiceCnt = 0, proofCnt = 0, wbCnt = 0;
      for (var qi = 0; qi < bank.questions.length; qi++) {
        var qq = bank.questions[qi];
        if (qq.kind === 'proof') proofCnt++;
        else choiceCnt++;
        if (state.stats[qq.key] && state.stats[qq.key].inWrongBook) wbCnt++;
      }

      var card = document.createElement('div');
      card.className = 'bank-card' + (isSel ? ' selected' : '');
      card.onclick = function () {
        toggleBankSelection(bank.bankId);
      };

      var check = document.createElement('div');
      check.className = 'bank-check';
      check.textContent = '✓';

      var info = document.createElement('div');
      info.className = 'bank-info';

      var nameEl = document.createElement('div');
      nameEl.className = 'bank-name';
      nameEl.textContent = bank.title;

      var descEl = document.createElement('div');
      descEl.className = 'bank-desc';
      descEl.textContent = bank.description || ('文件：' + bank.fileName);

      var metaRow = document.createElement('div');
      metaRow.className = 'bank-meta-tags';

      if (bank.subject && subjectGroups.length === 1) {
        var subjTag = document.createElement('span');
        subjTag.className = 'mini-tag';
        subjTag.textContent = bank.subject;
        metaRow.appendChild(subjTag);
      }

      var tag1 = document.createElement('span');
      tag1.className = 'mini-tag';
      tag1.textContent = '常规题 ' + choiceCnt;
      metaRow.appendChild(tag1);

      if (proofCnt > 0) {
        var tag2 = document.createElement('span');
        tag2.className = 'mini-tag';
        tag2.textContent = '证明题 ' + proofCnt;
        metaRow.appendChild(tag2);
      }
      if (wbCnt > 0) {
        var tag3 = document.createElement('span');
        tag3.className = 'mini-tag';
        tag3.style.color = 'var(--danger)';
        tag3.textContent = '错题 ' + wbCnt;
        metaRow.appendChild(tag3);
      }
      if (bank.source === 'imported') {
        var tag4 = document.createElement('span');
        tag4.className = 'mini-tag';
        tag4.textContent = '网页导入';
        metaRow.appendChild(tag4);
      }

      info.appendChild(nameEl);
      info.appendChild(descEl);
      info.appendChild(metaRow);
      card.appendChild(check);
      card.appendChild(info);
      return card;
    }

    if (subjectGroups.length <= 1) {
      bankContainer.className = 'bank-grid';
      for (var b = 0; b < state.banks.length; b++) {
        bankContainer.appendChild(createBankCardElement(state.banks[b]));
      }
    } else {
      bankContainer.className = '';
      for (var gIdx = 0; gIdx < subjectGroups.length; gIdx++) {
        (function (grp) {
          var block = document.createElement('div');
          block.className = 'subject-group-block';

          var hdr = document.createElement('div');
          hdr.className = 'subject-group-header';
          var hTitle = document.createElement('span');
          hTitle.textContent = '📁 科目：' + grp.subject + '（' + grp.list.length + ' 套题库）';
          var onlySubjBtn = document.createElement('button');
          onlySubjBtn.type = 'button';
          onlySubjBtn.className = 'text-link-btn';
          onlySubjBtn.textContent = '仅选本科目';
          onlySubjBtn.onclick = function () {
            state.prefs.selectedBankIds = grp.list.map(function (x) { return x.bankId; });
            savePrefs();
            renderHomeView();
          };
          hdr.appendChild(hTitle);
          hdr.appendChild(onlySubjBtn);
          block.appendChild(hdr);

          var subGrid = document.createElement('div');
          subGrid.className = 'bank-grid';
          for (var bi = 0; bi < grp.list.length; bi++) {
            subGrid.appendChild(createBankCardElement(grp.list[bi]));
          }
          block.appendChild(subGrid);
          bankContainer.appendChild(block);
        })(subjectGroups[gIdx]);
      }
    }

    // 3. 证明题隔离三选一药丸
    var regularTotal = 0, proofTotal = 0;
    for (var pi = 0; pi < bankPool.length; pi++) {
      if (bankPool[pi].kind === 'proof') proofTotal++;
      else regularTotal++;
    }

    var proofSection = document.getElementById('proofModeSection');
    var proofPillsWrap = document.getElementById('proofModePills');
    proofPillsWrap.textContent = '';

    if (proofTotal === 0 && state.prefs.proofMode !== 'no_proof') {
      state.prefs.proofMode = 'no_proof';
    }

    var proofOptions = [
      { id: 'no_proof', label: '常规选择题（默认 · 不含证明题 · ' + regularTotal + ' 题）', disabled: regularTotal === 0 },
      { id: 'only_proof', label: '专练证明题（仅抽证明题 · ' + proofTotal + ' 题）', disabled: proofTotal === 0 },
      { id: 'mixed', label: '全题型混合（含证明题 · ' + (regularTotal + proofTotal) + ' 题）', disabled: proofTotal === 0 }
    ];

    proofSection.style.display = proofTotal > 0 ? 'block' : 'none';
    for (var pm = 0; pm < proofOptions.length; pm++) {
      (function (opt) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'choice-pill' + (state.prefs.proofMode === opt.id ? ' selected' : '');
        btn.disabled = opt.disabled;
        btn.textContent = opt.label;
        btn.onclick = function () {
          state.prefs.proofMode = opt.id;
          savePrefs();
          renderHomeView();
        };
        proofPillsWrap.appendChild(btn);
      })(proofOptions[pm]);
    }

    // 3.5 按题库作用域隔离的知识章节筛选（多题库并存时按题库分栏展示，即使不同科目都有“第一章”也绝不重名串题！）
    var catSection = document.getElementById('categorySection');
    var catContainer = document.getElementById('categoryChipsContainer');
    catContainer.textContent = '';

    var modePool = bankPool.filter(function (q) {
      if (state.prefs.proofMode === 'no_proof') return q.kind !== 'proof';
      if (state.prefs.proofMode === 'only_proof') return q.kind === 'proof';
      return true;
    });

    var selectedBanksList = state.banks.filter(function (b) { return !!selBankSet[b.bankId]; });
    var validScopedCatMap = Object.create(null);
    var perBankCats = [];
    var totalDistinctScopedCats = 0;

    for (var sbi = 0; sbi < selectedBanksList.length; sbi++) {
      var curBank = selectedBanksList[sbi];
      var bCatCounts = Object.create(null);
      var bCatNames = [];
      for (var mqi = 0; mqi < modePool.length; mqi++) {
        if (modePool[mqi].bankId !== curBank.bankId) continue;
        var cName = modePool[mqi].category || '默认章节';
        if (!bCatCounts[cName]) {
          bCatCounts[cName] = 0;
          bCatNames.push(cName);
        }
        bCatCounts[cName]++;
      }
      bCatNames.sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
      if (bCatNames.length > 0) {
        var entriesForBank = [];
        for (var cn = 0; cn < bCatNames.length; cn++) {
          var sKey = makeKey(curBank.bankId, bCatNames[cn]);
          validScopedCatMap[sKey] = true;
          totalDistinctScopedCats++;
          entriesForBank.push({
            scopedKey: sKey,
            name: bCatNames[cn],
            count: bCatCounts[bCatNames[cn]]
          });
        }
        perBankCats.push({ bank: curBank, cats: entriesForBank });
      }
    }

    // 清理已不在当前勾选范围内的旧章节选择
    if (!Array.isArray(state.prefs.selectedScopedCats) || state.prefs.selectedScopedCats.length === 0) {
      state.prefs.selectedScopedCats = ['all'];
    } else if (state.prefs.selectedScopedCats.indexOf('all') === -1) {
      var keptCats = state.prefs.selectedScopedCats.filter(function (k) { return !!validScopedCatMap[k]; });
      state.prefs.selectedScopedCats = keptCats.length > 0 ? keptCats : ['all'];
    }

    if (totalDistinctScopedCats <= 1) {
      catSection.style.display = 'none';
      state.prefs.selectedScopedCats = ['all'];
    } else {
      catSection.style.display = 'block';
      var isAllCats = state.prefs.selectedScopedCats.indexOf('all') !== -1;

      var topChipsRow = document.createElement('div');
      topChipsRow.className = 'category-chips';

      var allCatBtn = document.createElement('button');
      allCatBtn.type = 'button';
      allCatBtn.className = 'cat-chip' + (isAllCats ? ' selected' : '');
      allCatBtn.textContent = '全部章节 (' + modePool.length + ')';
      allCatBtn.onclick = function () {
        state.prefs.selectedScopedCats = ['all'];
        savePrefs();
        renderHomeView();
      };
      topChipsRow.appendChild(allCatBtn);

      if (perBankCats.length === 1) {
        // 只勾选了 1 套题库：直接平铺展示该题库的清爽章节芯片
        for (var sc = 0; sc < perBankCats[0].cats.length; sc++) {
          (function (cItem) {
            var act = !isAllCats && state.prefs.selectedScopedCats.indexOf(cItem.scopedKey) !== -1;
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cat-chip' + (act ? ' selected' : '');
            btn.textContent = cItem.name + ' (' + cItem.count + ')';
            btn.onclick = function () {
              toggleScopedCategoryChip(cItem.scopedKey);
            };
            topChipsRow.appendChild(btn);
          })(perBankCats[0].cats[sc]);
        }
        catContainer.appendChild(topChipsRow);
      } else {
        // 同时勾选了多套题库：按题库分栏展示各自章节，彻底防止跨题库“第一章/极限”重名混淆
        catContainer.appendChild(topChipsRow);
        for (var pb = 0; pb < perBankCats.length; pb++) {
          var grpBox = document.createElement('div');
          grpBox.className = 'bank-cat-group';

          var grpTitle = document.createElement('div');
          grpTitle.className = 'bank-cat-group-title';
          grpTitle.textContent = '📘 ' + perBankCats[pb].bank.title + '：';
          grpBox.appendChild(grpTitle);

          var grpChips = document.createElement('div');
          grpChips.className = 'category-chips';
          for (var gc = 0; gc < perBankCats[pb].cats.length; gc++) {
            (function (cItem) {
              var act = !isAllCats && state.prefs.selectedScopedCats.indexOf(cItem.scopedKey) !== -1;
              var btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'cat-chip' + (act ? ' selected' : '');
              btn.textContent = cItem.name + ' (' + cItem.count + ')';
              btn.onclick = function () {
                toggleScopedCategoryChip(cItem.scopedKey);
              };
              grpChips.appendChild(btn);
            })(perBankCats[pb].cats[gc]);
          }
          grpBox.appendChild(grpChips);
          catContainer.appendChild(grpBox);
        }
      }
    }

    // 4. 细分原题型过滤芯片（根据已选章节联动计数）
    var originSection = document.getElementById('originTypeSection');
    var originChipsWrap = document.getElementById('originTypeChips');
    originChipsWrap.textContent = '';

    if (state.prefs.proofMode === 'only_proof') {
      originSection.style.display = 'none';
    } else {
      var originCounts = {};
      var distinctOrigins = [];
      for (var oi = 0; oi < modePool.length; oi++) {
        if (modePool[oi].kind === 'proof') continue;
        if (state.prefs.selectedScopedCats.indexOf('all') === -1 &&
            state.prefs.selectedScopedCats.indexOf(makeKey(modePool[oi].bankId, modePool[oi].category)) === -1) {
          continue;
        }
        var ot = modePool[oi].originType || '选择题';
        if (!originCounts[ot]) {
          originCounts[ot] = 0;
          distinctOrigins.push(ot);
        }
        originCounts[ot]++;
      }

      if (distinctOrigins.length <= 1) {
        originSection.style.display = 'none';
        if (state.prefs.selectedOriginTypes.indexOf('all') === -1) {
          state.prefs.selectedOriginTypes = ['all'];
        }
      } else {
        // 清理已不存在于当前题库范围的旧题型筛选，防止死锁为 0 题
        if (state.prefs.selectedOriginTypes.indexOf('all') === -1) {
          var validSel = state.prefs.selectedOriginTypes.filter(function (ot) { return !!originCounts[ot]; });
          state.prefs.selectedOriginTypes = validSel.length > 0 ? validSel : ['all'];
        }
        originSection.style.display = 'block';
        var isAllOrigin = state.prefs.selectedOriginTypes.indexOf('all') !== -1;

        var allChip = document.createElement('button');
        allChip.type = 'button';
        allChip.className = 'cat-chip' + (isAllOrigin ? ' selected' : '');
        var regularAfterCat = 0;
        for (var dKey in originCounts) regularAfterCat += originCounts[dKey];
        allChip.textContent = '全部常规题型 (' + regularAfterCat + ')';
        allChip.onclick = function () {
          state.prefs.selectedOriginTypes = ['all'];
          savePrefs();
          renderHomeView();
        };
        originChipsWrap.appendChild(allChip);

        for (var d = 0; d < distinctOrigins.length; d++) {
          (function (otName) {
            var active = !isAllOrigin && state.prefs.selectedOriginTypes.indexOf(otName) !== -1;
            var chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'cat-chip' + (active ? ' selected' : '');
            chip.textContent = otName + ' (' + originCounts[otName] + ')';
            chip.onclick = function () {
              toggleOriginTypeChip(otName);
            };
            originChipsWrap.appendChild(chip);
          })(distinctOrigins[d]);
        }
      }
    }

    // 5. 固定题量档位渲染
    var finalPool = getFilteredDrawPool();
    var availCount = finalPool.length;
    document.getElementById('availablePoolHint').textContent = '当前筛选范围共 ' + availCount + ' 题可抽取';

    var tiers = computeAdaptiveTiers(availCount);
    var resolved = resolveSelectedTierCount(tiers, state.prefs.selectedTier);

    var tierWrap = document.getElementById('drawCountTierPills');
    tierWrap.textContent = '';

    if (tiers.length === 0) {
      var emptyNote = document.createElement('div');
      emptyNote.className = 'muted-text';
      emptyNote.textContent = '当前所选条件下没有可抽取的题目，请勾选至少一套题库或切换题型范围。';
      tierWrap.appendChild(emptyNote);
    } else {
      for (var ti = 0; ti < tiers.length; ti++) {
        (function (tierObj) {
          var pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'choice-pill tier-pill' + (tierObj.value === resolved.value ? ' selected' : '');
          pill.textContent = tierObj.label;
          pill.onclick = function () {
            state.prefs.selectedTier = tierObj.value;
            savePrefs();
            renderHomeView();
          };
          tierWrap.appendChild(pill);
        })(tiers[ti]);
      }
    }

    // 同步开关与主按钮
    document.getElementById('toggleSmartWeight').checked = !!state.prefs.smartWeight;
    document.getElementById('toggleShuffleOptions').checked = !!state.prefs.shuffleOptions;
    document.getElementById('toggleAutoNext').checked = !!state.prefs.autoNext;

    var startBtn = document.getElementById('startQuizMainBtn');
    if (availCount <= 0) {
      startBtn.disabled = true;
      startBtn.textContent = '当前范围无可抽题目';
    } else {
      startBtn.disabled = false;
      startBtn.textContent = '🎲 开始随机抽题（' + resolved.count + ' 题）';
    }
  }

  function toggleBankSelection(bankId) {
    var list = (state.prefs.selectedBankIds || []).slice();
    var idx = list.indexOf(bankId);
    if (idx !== -1) {
      if (list.length === 1) {
        showToast('请至少保留勾选 1 套题库');
        return;
      }
      list.splice(idx, 1);
    } else {
      list.push(bankId);
    }
    state.prefs.selectedBankIds = list;
    savePrefs();
    renderHomeView();
  }

  function toggleScopedCategoryChip(scopedKey) {
    var cur = (state.prefs.selectedScopedCats || []).filter(function (x) { return x !== 'all'; });
    var idx = cur.indexOf(scopedKey);
    if (idx !== -1) cur.splice(idx, 1);
    else cur.push(scopedKey);
    if (cur.length === 0) cur = ['all'];
    state.prefs.selectedScopedCats = cur;
    savePrefs();
    renderHomeView();
  }

  function toggleOriginTypeChip(otName) {
    var cur = (state.prefs.selectedOriginTypes || []).filter(function (x) { return x !== 'all'; });
    var idx = cur.indexOf(otName);
    if (idx !== -1) cur.splice(idx, 1);
    else cur.push(otName);
    if (cur.length === 0) cur = ['all'];
    state.prefs.selectedOriginTypes = cur;
    savePrefs();
    renderHomeView();
  }

  /* ========================================================================
     随机无放回抽样算法（支持智能防死角加权随机 & 选项乱序映射）
     ======================================================================== */
  function sampleQuestionsRandomly(pool, drawCount, useSmartWeight) {
    var n = Math.min(drawCount, pool.length);
    if (n <= 0) return [];

    if (!useSmartWeight) {
      var copy = pool.slice();
      for (var i = copy.length - 1; i > 0; i--) {
        var r = Math.floor(Math.random() * (i + 1));
        var tmp = copy[i];
        copy[i] = copy[r];
        copy[r] = tmp;
      }
      return copy.slice(0, n);
    }

    // Efraimidis-Spirakis 加权无放回随机抽样：
    // 未做新题权重 4.5，错题本/曾错1次权重 3.5，已熟练题权重 1.0（既优先扫盲消错，又保留随机性）
    var keyed = pool.map(function (q) {
      var rec = state.stats[q.key];
      var weight = 1.0;
      if (!rec || rec.attempts === 0) weight = 4.5;
      else if (rec.inWrongBook || rec.wrongStreak >= 1) weight = 3.5;
      var u = Math.random();
      if (u <= 1e-9) u = 1e-9;
      var score = Math.pow(u, 1.0 / weight);
      return { q: q, score: score };
    });

    keyed.sort(function (a, b) { return b.score - a.score; });
    var picked = keyed.slice(0, n).map(function (item) { return item.q; });

    // 再对抽出的题目顺序洗牌一次，避免前几题全是未做题、后几题全是老题的模式感
    for (var j = picked.length - 1; j > 0; j--) {
      var rj = Math.floor(Math.random() * (j + 1));
      var t2 = picked[j];
      picked[j] = picked[rj];
      picked[rj] = t2;
    }
    return picked;
  }

  function shouldAllowShuffleForQuestion(q) {
    if (q.kind !== 'choice') return false;
    if (q.originType === '判断题' || q.options.length <= 2) return false;
    // 若选项文本包含“以上结论都不对”之类依赖顺序的表述，则保持原序
    for (var i = 0; i < q.options.length; i++) {
      if (/以上|上述|均不|全选/.test(q.options[i].text)) return false;
    }
    return true;
  }

  function buildSessionItem(q, enableShuffle) {
    var letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
    var displayOptions = [];

    if (q.kind === 'choice') {
      var srcOpts = q.options.slice();
      var shuffled = false;
      if (enableShuffle && shouldAllowShuffleForQuestion(q)) {
        shuffled = true;
        for (var i = srcOpts.length - 1; i > 0; i--) {
          var r = Math.floor(Math.random() * (i + 1));
          var tmp = srcOpts[i];
          srcOpts[i] = srcOpts[r];
          srcOpts[r] = tmp;
        }
      }
      for (var k = 0; k < srcOpts.length; k++) {
        displayOptions.push({
          displayKey: shuffled ? (letters[k] || srcOpts[k].id) : srcOpts[k].id,
          origId: srcOpts[k].id,
          text: srcOpts[k].text
        });
      }
    }

    return {
      question: q,
      displayOptions: displayOptions,
      selectedOrigIds: [],
      status: 'unanswered', // 'unanswered' | 'verifying' (证明题点了会做待二次确认) | 'right' | 'wrong' | 'dont_know'
      proofFirstPick: null, // 'know' | 'dont_know'
      countedInStats: false,
      autoAddedThisTurn: false,
      streakAfterJudge: 0
    };
  }

  function startQuizSession(questionsList, modeTitle, replayConfig) {
    if (!questionsList || questionsList.length === 0) {
      showToast('当前没有可抽取的题目');
      return;
    }
    clearAutoNextTimer();
    var items = [];
    for (var i = 0; i < questionsList.length; i++) {
      items.push(buildSessionItem(questionsList[i], state.prefs.shuffleOptions));
    }

    state.session = {
      title: modeTitle || '随机抽题',
      items: items,
      currentIndex: 0,
      startedAt: Date.now()
    };
    if (replayConfig) {
      state.lastSessionConfig = replayConfig;
    }

    document.getElementById('navQuizBtn').style.display = 'inline-flex';
    document.getElementById('quizInlineAutoNext').checked = !!state.prefs.autoNext;
    switchView('view-quiz');
    renderActiveQuestion();
  }

  /* ========================================================================
     视图 2：答题工作台渲染与判分状态机
     ======================================================================== */
  function clearAutoNextTimer() {
    if (state.autoNextTimer) {
      clearTimeout(state.autoNextTimer);
      state.autoNextTimer = null;
    }
  }

  function renderActiveQuestion() {
    if (!state.session) return;
    clearAutoNextTimer();

    var sess = state.session;
    var idx = sess.currentIndex;
    var total = sess.items.length;
    var item = sess.items[idx];
    var q = item.question;
    var rec = getRecord(q.key);

    // 1. 顶部进度条
    document.getElementById('quizProgressLabel').textContent = '第 ' + (idx + 1) + ' / ' + total + ' 题';
    document.getElementById('quizProgressBar').style.width = (((idx + 1) / total) * 100) + '%';
    document.getElementById('quizModeTagText').textContent = sess.title;

    // 2. 题头标签与错题本按钮
    var tagsWrap = document.getElementById('qHeaderTags');
    tagsWrap.textContent = '';

    var typeBadge = document.createElement('span');
    if (q.kind === 'proof') {
      typeBadge.className = 'q-type-badge proof';
      typeBadge.textContent = '证明题';
    } else if (q.mode === 'multiple') {
      typeBadge.className = 'q-type-badge multi';
      typeBadge.textContent = '多选题';
    } else {
      typeBadge.className = 'q-type-badge';
      typeBadge.textContent = q.originType === '判断题' ? '判断题' : '单选题';
    }
    tagsWrap.appendChild(typeBadge);

    if (q.originType && q.originType !== '选择题' && q.originType !== '判断题' && q.originType !== '证明题') {
      var origBadge = document.createElement('span');
      origBadge.className = 'q-origin-tag';
      origBadge.textContent = q.originType;
      tagsWrap.appendChild(origBadge);
    }

    var catBadge = document.createElement('span');
    catBadge.className = 'q-origin-tag';
    catBadge.textContent = q.bankTitle + (q.sourceRef ? (' · ' + q.sourceRef) : '');
    tagsWrap.appendChild(catBadge);

    if (rec.totalWrong > 0) {
      var errTag = document.createElement('span');
      errTag.className = 'q-streak-tag';
      errTag.textContent = '历史未掌握 ' + rec.totalWrong + ' 次';
      tagsWrap.appendChild(errTag);
    }

    updateWrongBookToggleButton(q.key);

    // 3. 渲染题干（含数学公式）
    var stemEl = document.getElementById('qStemContainer');
    window.MathRenderer.renderRichText(stemEl, (idx + 1) + '. ' + q.stem);

    // 4. 分题型渲染交互区
    var optsContainer = document.getElementById('qOptionsContainer');
    var proofContainer = document.getElementById('qProofContainer');
    var dontKnowBtn = document.getElementById('dontKnowBtn');
    var submitMultiBtn = document.getElementById('submitMultiBtn');

    if (q.kind === 'choice') {
      optsContainer.style.display = 'flex';
      proofContainer.style.display = 'none';
      renderChoiceOptions(item);

      var isLocked = item.status !== 'unanswered';
      dontKnowBtn.style.display = isLocked ? 'none' : 'inline-flex';
      submitMultiBtn.style.display = (!isLocked && q.mode === 'multiple') ? 'inline-flex' : 'none';
    } else {
      optsContainer.style.display = 'none';
      proofContainer.style.display = 'block';
      dontKnowBtn.style.display = 'none';
      submitMultiBtn.style.display = 'none';
      renderProofInteraction(item);
    }

    // 5. 解析面板显隐
    renderExplanationSection(item);

    // 6. 底部上/下一题按钮状态
    document.getElementById('prevQuestionBtn').disabled = idx === 0;
    var nextBtn = document.getElementById('nextQuestionBtn');
    nextBtn.textContent = (idx === total - 1) ? '完成本轮并查看结算 →' : '下一题 →';
    // 证明题点“会做”尚未完成二次确认时，禁用下一题防漏判
    nextBtn.disabled = (item.status === 'verifying');

    // 7. 右侧答题卡矩阵与实时统计
    renderAnswerSheet();
  }

  function updateWrongBookToggleButton(qKey) {
    var btn = document.getElementById('qToggleWrongBookBtn');
    var rec = getRecord(qKey);
    if (rec.inWrongBook) {
      btn.className = 'fav-wrong-btn in-book';
      btn.textContent = '★ 已在错题本（点击移出）';
    } else {
      btn.className = 'fav-wrong-btn';
      btn.textContent = '☆ 加入错题本';
    }
  }

  function renderChoiceOptions(item) {
    var wrap = document.getElementById('qOptionsContainer');
    wrap.textContent = '';
    var q = item.question;
    var isLocked = item.status !== 'unanswered';
    var correctSet = {};
    for (var c = 0; c < q.correctOptionIds.length; c++) correctSet[q.correctOptionIds[c]] = true;

    for (var i = 0; i < item.displayOptions.length; i++) {
      (function (dOpt) {
        var isPicked = item.selectedOrigIds.indexOf(dOpt.origId) !== -1;
        var isCorrectOpt = !!correctSet[dOpt.origId];

        var btn = document.createElement('button');
        btn.type = 'button';
        var cls = 'option-item';
        var statusText = '';

        if (!isLocked) {
          if (isPicked) cls += ' selected';
        } else {
          cls += ' locked';
          if (isCorrectOpt && isPicked) {
            cls += ' state-correct';
            statusText = '✓ 正确';
          } else if (isCorrectOpt && !isPicked) {
            cls += (q.mode === 'multiple' && item.status === 'wrong') ? ' state-missed' : ' state-correct';
            statusText = (q.mode === 'multiple' && item.status === 'wrong') ? '漏选' : '✓ 正确答案';
          } else if (!isCorrectOpt && isPicked) {
            cls += ' state-wrong';
            statusText = '✕ 选错';
          }
        }
        btn.className = cls;

        var keyBadge = document.createElement('span');
        keyBadge.className = 'option-key';
        keyBadge.textContent = dOpt.displayKey;

        var textSpan = document.createElement('span');
        textSpan.className = 'option-text';
        window.MathRenderer.appendRichContent(textSpan, dOpt.text);

        btn.appendChild(keyBadge);
        btn.appendChild(textSpan);

        if (statusText) {
          var tag = document.createElement('span');
          tag.className = 'option-status-tag';
          tag.textContent = statusText;
          btn.appendChild(tag);
        }

        if (!isLocked) {
          btn.onclick = function () {
            onChoiceOptionClick(dOpt.origId);
          };
        }

        wrap.appendChild(btn);
      })(item.displayOptions[i]);
    }
  }

  function onChoiceOptionClick(origId) {
    var item = state.session.items[state.session.currentIndex];
    if (item.status !== 'unanswered') return;
    var q = item.question;

    if (q.mode === 'single') {
      item.selectedOrigIds = [origId];
      judgeChoiceItem(item);
    } else {
      var idx = item.selectedOrigIds.indexOf(origId);
      if (idx !== -1) item.selectedOrigIds.splice(idx, 1);
      else item.selectedOrigIds.push(origId);
      renderChoiceOptions(item);
    }
  }

  function judgeChoiceItem(item) {
    if (item.status !== 'unanswered') return;
    var q = item.question;
    if (item.selectedOrigIds.length === 0) {
      showToast('请至少选择 1 个选项');
      return;
    }

    var correct = q.correctOptionIds.slice().sort().join(',');
    var picked = item.selectedOrigIds.slice().sort().join(',');
    var isRight = (correct === picked);

    finalizeAttemptOutcome(item, isRight ? 'right' : 'wrong');
    renderActiveQuestion();

    if (isRight && state.prefs.autoNext) {
      scheduleAutoAdvance();
    }
  }

  function triggerDontKnowChoice() {
    if (!state.session) return;
    var item = state.session.items[state.session.currentIndex];
    if (item.status !== 'unanswered' || item.question.kind !== 'choice') return;

    item.selectedOrigIds = [];
    finalizeAttemptOutcome(item, 'dont_know');
    renderActiveQuestion();
  }

  /**
   * 证明题：「直接选会做/不会做 -> 均展示答案与过程 -> 选会做必须二次确认写得对不对」
   */
  function renderProofInteraction(item) {
    var wrap = document.getElementById('qProofContainer');
    wrap.textContent = '';

    if (item.status === 'unanswered') {
      var box = document.createElement('div');
      box.className = 'proof-decision-box';

      var hint = document.createElement('div');
      hint.className = 'proof-decision-hint';
      hint.textContent = '💡 请先在草稿纸或脑海中构思本题证明思路，然后直接选择你会不会做（无论选哪个都会立即展示完整标准证明过程）：';
      box.appendChild(hint);

      var btnRow = document.createElement('div');
      btnRow.className = 'proof-btn-row';

      var knowBtn = document.createElement('button');
      knowBtn.type = 'button';
      knowBtn.className = 'proof-pick-btn know';
      knowBtn.textContent = '✅ 会做（查看证明过程并核对）';
      knowBtn.onclick = function () {
        item.proofFirstPick = 'know';
        item.status = 'verifying';
        renderActiveQuestion();
      };

      var dkBtn = document.createElement('button');
      dkBtn.type = 'button';
      dkBtn.className = 'proof-pick-btn dont-know';
      dkBtn.textContent = '🤔 不会做（直接看证明过程）';
      dkBtn.onclick = function () {
        item.proofFirstPick = 'dont_know';
        finalizeAttemptOutcome(item, 'dont_know');
        renderActiveQuestion();
      };

      btnRow.appendChild(knowBtn);
      btnRow.appendChild(dkBtn);
      box.appendChild(btnRow);
      wrap.appendChild(box);
      return;
    }

    // 若用户刚才选了「会做」，现在正处于二次确认态 ('verifying')，展示醒目核对确认栏
    if (item.status === 'verifying') {
      var confirmBar = document.createElement('div');
      confirmBar.className = 'proof-confirm-bar';
      confirmBar.id = 'proofSecondConfirmBar';

      var cTitle = document.createElement('div');
      cTitle.className = 'proof-confirm-title';
      cTitle.textContent = '🔍 二次核对：请对照下方的标准证明过程与自检核对点，确认你写的证明是否严谨无误？';
      confirmBar.appendChild(cTitle);

      var cActions = document.createElement('div');
      cActions.className = 'proof-confirm-actions';

      var yesBtn = document.createElement('button');
      yesBtn.type = 'button';
      yesBtn.className = 'confirm-yes-btn';
      yesBtn.textContent = '✓ 核对无误，确实做对了';
      yesBtn.onclick = function () {
        finalizeAttemptOutcome(item, 'right');
        renderActiveQuestion();
        if (state.prefs.autoNext) {
          scheduleAutoAdvance();
        }
      };

      var noBtn = document.createElement('button');
      noBtn.type = 'button';
      noBtn.className = 'confirm-no-btn';
      noBtn.textContent = '✕ 有疏漏 / 写错了（记错 1 次）';
      noBtn.onclick = function () {
        finalizeAttemptOutcome(item, 'wrong');
        renderActiveQuestion();
      };

      cActions.appendChild(yesBtn);
      cActions.appendChild(noBtn);
      confirmBar.appendChild(cActions);
      wrap.appendChild(confirmBar);
    }
  }

  /**
   * 统一归档单道题的当次作答结果与“累计 2 次未掌握自动进错题本”状态机
   */
  function finalizeAttemptOutcome(item, finalStatus) {
    item.status = finalStatus;
    if (item.countedInStats) return;
    item.countedInStats = true;

    var q = item.question;
    var rec = getRecord(q.key);
    rec.attempts += 1;

    if (finalStatus === 'right') {
      rec.rightCount += 1;
      item.streakAfterJudge = rec.wrongStreak;
    } else {
      // 'wrong' 或 'dont_know' 均计 1 次未掌握
      rec.totalWrong += 1;
      rec.wrongStreak += 1;
      item.streakAfterJudge = rec.wrongStreak;

      if (rec.wrongStreak >= 2 && !rec.inWrongBook) {
        rec.inWrongBook = true;
        rec.wrongReason = 'auto';
        rec.addedAt = Date.now();
        item.autoAddedThisTurn = true;
        showToast('📕 本题已累计 2 次未掌握，已自动加入错题本');
      }
    }

    saveStats();
    updateHeaderCounters();
  }

  function renderExplanationSection(item) {
    var panel = document.getElementById('qExplanationPanel');
    var q = item.question;

    // 未揭晓时不显示解析；若为单选题开启自动跳题且答对了，用户点“上一题”回看时依然能看到解析！
    if (item.status === 'unanswered') {
      panel.style.display = 'none';
      return;
    }

    panel.style.display = 'block';
    var summaryBar = document.getElementById('qExpSummaryBar');
    var bodyContainer = document.getElementById('qExpStructuredBody');
    summaryBar.textContent = '';
    bodyContainer.textContent = '';

    var compareDiv = document.createElement('div');
    compareDiv.className = 'ans-compare';

    if (q.kind === 'choice') {
      // 映射为当前显示的选项字母 A/B/C/D
      var origToDisplay = {};
      for (var i = 0; i < item.displayOptions.length; i++) {
        origToDisplay[item.displayOptions[i].origId] = item.displayOptions[i].displayKey;
      }
      var rightDisp = q.correctOptionIds.map(function (id) { return origToDisplay[id] || id; }).sort().join('');
      var userDisp = item.selectedOrigIds.map(function (id) { return origToDisplay[id] || id; }).sort().join('');

      var rightSpan = document.createElement('span');
      rightSpan.className = 'ans-correct-text';
      rightSpan.textContent = '正确答案：' + rightDisp;
      compareDiv.appendChild(rightSpan);

      var userSpan = document.createElement('span');
      if (item.status === 'right') {
        userSpan.className = 'ans-correct-text';
        userSpan.textContent = '✓ 你的选择：' + userDisp + '（回答正确）';
      } else if (item.status === 'dont_know') {
        userSpan.className = 'ans-user-dk';
        userSpan.textContent = '🤔 你选择了：不会做';
      } else {
        userSpan.className = 'ans-user-wrong';
        userSpan.textContent = '✕ 你的选择：' + userDisp;
      }
      compareDiv.appendChild(userSpan);
    } else {
      var pSpan = document.createElement('span');
      if (item.status === 'verifying') {
        pSpan.className = 'ans-user-dk';
        pSpan.textContent = '📖 标准证明过程已展开（请在上方完成核对确认）';
      } else if (item.status === 'right') {
        pSpan.className = 'ans-correct-text';
        pSpan.textContent = '✓ 已核对确认：证明正确';
      } else if (item.status === 'dont_know') {
        pSpan.className = 'ans-user-dk';
        pSpan.textContent = '🤔 不会做 · 请重点学习下方破题思路与分步证明';
      } else {
        pSpan.className = 'ans-user-wrong';
        pSpan.textContent = '✕ 自评有疏漏 · 已记 1 次未掌握';
      }
      compareDiv.appendChild(pSpan);
    }
    summaryBar.appendChild(compareDiv);

    // 右侧错题本进度提醒角标
    var rec = getRecord(q.key);
    if (item.status === 'wrong' || item.status === 'dont_know') {
      var notice = document.createElement('span');
      if (rec.inWrongBook) {
        notice.className = 'wrong-book-notice auto-in';
        notice.textContent = item.autoAddedThisTurn
          ? '📕 累计 2 次未掌握，已自动收入错题本'
          : '★ 本题已在错题本中（累计未掌握 ' + rec.totalWrong + ' 次）';
      } else {
        notice.className = 'wrong-book-notice warn-1';
        notice.textContent = '⚠️ 已累计 ' + rec.wrongStreak + ' 次未掌握（满 2 次将自动加入错题本）';
      }
      summaryBar.appendChild(notice);
    }

    // 正文：选择题渲染结构化解析；证明题渲染 破题思路 + 分步证明 + 核对点
    if (q.kind === 'choice') {
      window.MathRenderer.renderStructuredExplanation(bodyContainer, q.explanation);
    } else {
      renderProofSolutionBlocks(bodyContainer, q);
    }

    // 绑定个人随手笔记输入框（每次动态按题目 key 获取当前最新记录，避免存档导入后闭包滞留）
    var noteInput = document.getElementById('qPersonalNoteInput');
    noteInput.value = rec.note || '';
    noteInput.onchange = function () {
      var latestRec = getRecord(q.key);
      latestRec.note = noteInput.value.trim();
      saveStats();
    };
    noteInput.onblur = noteInput.onchange;
  }

  function renderProofSolutionBlocks(container, q) {
    if (q.keyIdea) {
      var ideaSec = document.createElement('div');
      ideaSec.className = 'exp-section exp-section-idea';
      var ideaLabel = document.createElement('div');
      ideaLabel.className = 'exp-section-label';
      ideaLabel.textContent = '💡 破题核心思路';
      var ideaBody = document.createElement('div');
      window.MathRenderer.appendRichContent(ideaBody, q.keyIdea);
      ideaSec.appendChild(ideaLabel);
      ideaSec.appendChild(ideaBody);
      container.appendChild(ideaSec);
    }

    var stepSec = document.createElement('div');
    stepSec.className = 'exp-section exp-section-steps';
    var stepLabel = document.createElement('div');
    stepLabel.className = 'exp-section-label';
    stepLabel.textContent = '📝 完整标准证明过程';
    stepSec.appendChild(stepLabel);

    var stepsList = q.proofSteps && q.proofSteps.length > 0 ? q.proofSteps : ['暂无分步过程'];
    for (var i = 0; i < stepsList.length; i++) {
      var sDiv = document.createElement('div');
      sDiv.className = 'exp-step-item';
      window.MathRenderer.appendRichContent(sDiv, stepsList[i]);
      stepSec.appendChild(sDiv);
    }
    container.appendChild(stepSec);

    if (q.checkPoints && q.checkPoints.length > 0) {
      var cpSec = document.createElement('div');
      cpSec.className = 'exp-section exp-section-pitfall';
      var cpLabel = document.createElement('div');
      cpLabel.className = 'exp-section-label';
      cpLabel.textContent = '⚠️ 关键得分点与易漏细节自检';
      cpSec.appendChild(cpLabel);

      var ul = document.createElement('ul');
      ul.className = 'proof-checkpoints-list';
      for (var c = 0; c < q.checkPoints.length; c++) {
        var li = document.createElement('li');
        var mark = document.createElement('span');
        mark.textContent = '☑';
        var txt = document.createElement('span');
        window.MathRenderer.appendRichContent(txt, q.checkPoints[c]);
        li.appendChild(mark);
        li.appendChild(txt);
        ul.appendChild(li);
      }
      cpSec.appendChild(ul);
      container.appendChild(cpSec);
    }
  }

  function renderAnswerSheet() {
    if (!state.session) return;
    var grid = document.getElementById('answerSheetGrid');
    grid.textContent = '';

    var rightCnt = 0, wrongCnt = 0, dkCnt = 0;
    for (var i = 0; i < state.session.items.length; i++) {
      (function (idx) {
        var it = state.session.items[idx];
        if (it.status === 'right') rightCnt++;
        else if (it.status === 'wrong') wrongCnt++;
        else if (it.status === 'dont_know') dkCnt++;

        var cell = document.createElement('button');
        cell.type = 'button';
        var cls = 'sheet-cell';
        if (idx === state.session.currentIndex) cls += ' current';
        if (it.status === 'right') cls += ' ans-right';
        else if (it.status === 'wrong') cls += ' ans-wrong';
        else if (it.status === 'dont_know') cls += ' ans-dk';
        cell.className = cls;
        cell.textContent = String(idx + 1);

        var rec = state.stats[it.question.key];
        if (rec && rec.inWrongBook) {
          var star = document.createElement('span');
          star.className = 'sheet-star';
          star.textContent = '★';
          cell.appendChild(star);
        }

        cell.onclick = function () {
          var curItem = state.session.items[state.session.currentIndex];
          if (curItem.status === 'verifying') {
            showToast('请先完成当前证明题的二次对错确认');
            return;
          }
          state.session.currentIndex = idx;
          renderActiveQuestion();
        };
        grid.appendChild(cell);
      })(i);
    }

    document.getElementById('liveRightStat').textContent = '✓ 答对: ' + rightCnt;
    document.getElementById('liveWrongStat').textContent = '✕ 答错: ' + wrongCnt;
    document.getElementById('liveDkStat').textContent = '? 不会: ' + dkCnt;
  }

  function scheduleAutoAdvance() {
    clearAutoNextTimer();
    if (!state.session) return;
    var targetSession = state.session;
    var targetIndex = state.session.currentIndex;
    state.autoNextTimer = setTimeout(function () {
      state.autoNextTimer = null;
      if (!document.getElementById('view-quiz').classList.contains('active')) return;
      if (state.session !== targetSession || state.session.currentIndex !== targetIndex) return;
      goNextQuestion();
    }, 550);
  }

  function goPrevQuestion() {
    if (!state.session) return;
    clearAutoNextTimer();
    var cur = state.session.items[state.session.currentIndex];
    if (cur.status === 'verifying') {
      showToast('请先确认当前证明题是否做对');
      return;
    }
    if (state.session.currentIndex > 0) {
      state.session.currentIndex--;
      renderActiveQuestion();
    }
  }

  function goNextQuestion() {
    if (!state.session) return;
    clearAutoNextTimer();
    var cur = state.session.items[state.session.currentIndex];
    if (cur.status === 'verifying') {
      showToast('请先完成上方二次确认：核对你的证明是否正确');
      var bar = document.getElementById('proofSecondConfirmBar');
      if (bar) bar.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (state.session.currentIndex < state.session.items.length - 1) {
      state.session.currentIndex++;
      renderActiveQuestion();
    } else {
      showSessionSummary();
    }
  }

  /* ========================================================================
     手动切换当前题目的错题本状态
     ======================================================================== */
  function toggleWrongBookForQuestion(qKey) {
    var rec = getRecord(qKey);
    if (!rec.inWrongBook) {
      rec.inWrongBook = true;
      rec.wrongReason = 'manual';
      rec.addedAt = Date.now();
      saveStats();
      updateHeaderCounters();
      showToast('★ 已手动加入错题本');
    } else {
      removeSingleFromWrongBook(qKey, true);
    }
    if (state.session) {
      updateWrongBookToggleButton(state.session.items[state.session.currentIndex].question.key);
      renderAnswerSheet();
    }
  }

  function removeSingleFromWrongBook(qKey, allowUndo) {
    var rec = getRecord(qKey);
    if (!rec.inWrongBook) return;

    var snapshot = {
      key: qKey,
      wrongStreak: rec.wrongStreak,
      wrongReason: rec.wrongReason,
      addedAt: rec.addedAt
    };

    rec.inWrongBook = false;
    rec.wrongStreak = 0; // 移除后连续未掌握计数归零；日后若再累计错2次仍会重新自动入本
    rec.wrongReason = '';
    saveStats();
    updateHeaderCounters();

    if (allowUndo) {
      showToast('已从错题本移出', function () {
        var r = getRecord(snapshot.key);
        r.inWrongBook = true;
        r.wrongStreak = Math.max(r.wrongStreak, snapshot.wrongStreak);
        r.wrongReason = r.wrongReason || snapshot.wrongReason;
        r.addedAt = snapshot.addedAt || Date.now();
        saveStats();
        updateHeaderCounters();
        if (document.getElementById('view-wrongbook').classList.contains('active')) {
          renderWrongBookView();
        }
        if (state.session) {
          updateWrongBookToggleButton(state.session.items[state.session.currentIndex].question.key);
          renderAnswerSheet();
        }
        showToast('✓ 已撤回移出操作');
      });
    }
  }

  /* ========================================================================
     视图 3：本轮结算报告页
     ======================================================================== */
  function showSessionSummary() {
    if (!state.session) return;
    // 检查是否存在点击了“会做”却尚未完成二次确认的证明题，防止绕过判分直接结算
    for (var vi = 0; vi < state.session.items.length; vi++) {
      if (state.session.items[vi].status === 'verifying') {
        state.session.currentIndex = vi;
        if (!document.getElementById('view-quiz').classList.contains('active')) {
          switchView('view-quiz');
        }
        renderActiveQuestion();
        showToast('请先完成第 ' + (vi + 1) + ' 题（证明题）的二次核对确认后再结算');
        var bar = document.getElementById('proofSecondConfirmBar');
        if (bar) bar.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
    }
    clearAutoNextTimer();

    var items = state.session.items;
    var right = 0, wrong = 0, dk = 0, unanswered = 0;
    var unmasteredQuestions = [];
    var newlyAutoAdded = [];

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.status === 'right') right++;
      else if (it.status === 'wrong') {
        wrong++;
        unmasteredQuestions.push(it.question);
      } else if (it.status === 'dont_know') {
        dk++;
        unmasteredQuestions.push(it.question);
      } else {
        unanswered++;
      }
      if (it.autoAddedThisTurn) newlyAutoAdded.push(it.question);
    }

    var answeredCount = right + wrong + dk;
    var rate = answeredCount > 0 ? Math.round((right / answeredCount) * 100) : 0;
    var elapsedSec = Math.max(1, Math.round((Date.now() - state.session.startedAt) / 1000));
    var minPart = Math.floor(elapsedSec / 60);
    var secPart = elapsedSec % 60;

    document.getElementById('summarySubTitle').textContent =
      state.session.title + ' · 共 ' + items.length + ' 题 · 用时 ' + (minPart > 0 ? (minPart + '分') : '') + secPart + '秒';
    document.getElementById('summaryAccuracyText').textContent = rate + '%';

    var metricsRow = document.getElementById('summaryMetricsRow');
    metricsRow.textContent = '';
    var metricItems = [
      { label: '✓ 答对', val: right, color: 'var(--success)' },
      { label: '✕ 答错', val: wrong, color: 'var(--danger)' },
      { label: '🤔 不会做', val: dk, color: 'var(--warning)' },
      { label: '📕 本轮新入错题本', val: newlyAutoAdded.length, color: 'var(--danger)' }
    ];
    if (unanswered > 0) {
      metricItems.push({ label: '未作答', val: unanswered, color: 'var(--text-muted)' });
    }

    for (var m = 0; m < metricItems.length; m++) {
      var box = document.createElement('div');
      box.innerHTML = '';
      var vEl = document.createElement('div');
      vEl.style.fontSize = '24px';
      vEl.style.fontWeight = '800';
      vEl.style.color = metricItems[m].color;
      vEl.textContent = String(metricItems[m].val);
      var lEl = document.createElement('div');
      lEl.className = 'section-sub';
      lEl.textContent = metricItems[m].label;
      box.appendChild(vEl);
      box.appendChild(lEl);
      metricsRow.appendChild(box);
    }

    var retryBtn = document.getElementById('retryWrongThisRoundBtn');
    if (unmasteredQuestions.length > 0) {
      retryBtn.style.display = 'inline-flex';
      retryBtn.textContent = '🔥 立即重练本轮未掌握的题（' + unmasteredQuestions.length + ' 题）';
      retryBtn.onclick = function () {
        startQuizSession(unmasteredQuestions, '本轮错题与不会做重练', null);
      };
    } else {
      retryBtn.style.display = 'none';
    }

    var newWrongSec = document.getElementById('summaryNewWrongSection');
    newWrongSec.textContent = '';
    if (newlyAutoAdded.length > 0) {
      var h = document.createElement('div');
      h.className = 'section-title';
      h.style.marginBottom = '10px';
      h.textContent = '📕 本轮因累计满 2 次未掌握而自动加入错题本的题目（' + newlyAutoAdded.length + ' 题）：';
      newWrongSec.appendChild(h);

      for (var nw = 0; nw < newlyAutoAdded.length; nw++) {
        var row = document.createElement('div');
        row.className = 'exp-section exp-section-pitfall';
        window.MathRenderer.renderRichText(row, (nw + 1) + '. [' + newlyAutoAdded[nw].bankTitle + '] ' + newlyAutoAdded[nw].stem);
        newWrongSec.appendChild(row);
      }
    }

    switchView('view-summary');
  }

  function getFilteredWrongBookEntries(allWb) {
    var kw = (document.getElementById('wbSearchInput').value || '').trim().toLowerCase();
    var bankVal = document.getElementById('wbBankFilter').value || 'all';
    var kindVal = document.getElementById('wbKindFilter').value || 'all';
    var srcVal = document.getElementById('wbSourceFilter').value || 'all';
    var sortVal = document.getElementById('wbSortSelect').value || 'recent';

    var filtered = allWb.filter(function (entry) {
      var q = entry.q;
      var rec = entry.rec;
      if (bankVal !== 'all' && q.bankId !== bankVal) return false;
      if (kindVal !== 'all' && q.kind !== kindVal) return false;
      if (srcVal !== 'all' && rec.wrongReason !== srcVal) return false;
      if (kw) {
        var proofText = (q.proofSteps ? q.proofSteps.join(' ') : '') + ' ' + (q.checkPoints ? q.checkPoints.join(' ') : '');
        var hay = (q.stem + ' ' + (q.explanation || '') + ' ' + (q.keyIdea || '') + ' ' + proofText + ' ' + (rec.note || '') + ' ' + q.category).toLowerCase();
        if (q.options) {
          for (var oi = 0; oi < q.options.length; oi++) hay += ' ' + q.options[oi].text.toLowerCase();
        }
        if (hay.indexOf(kw) === -1) return false;
      }
      return true;
    });

    if (sortVal === 'most_wrong') {
      filtered.sort(function (a, b) { return (b.rec.totalWrong - a.rec.totalWrong) || (b.rec.addedAt - a.rec.addedAt); });
    } else if (sortVal === 'id_order') {
      filtered.sort(function (a, b) { return a.q.orderIndex - b.q.orderIndex; });
    } else {
      filtered.sort(function (a, b) { return (b.rec.addedAt || 0) - (a.rec.addedAt || 0); });
    }
    return filtered;
  }
  function getAllWrongBookQuestions() {
    var list = [];
    for (var b = 0; b < state.banks.length; b++) {
      var qs = state.banks[b].questions;
      for (var i = 0; i < qs.length; i++) {
        var rec = state.stats[qs[i].key];
        if (rec && rec.inWrongBook) {
          list.push({ q: qs[i], rec: rec });
        }
      }
    }
    return list;
  }

  function renderWrongBookView() {
    updateHeaderCounters();
    var allWb = getAllWrongBookQuestions();

    // 1. 更新所属题库筛选下拉框
    var bankSelect = document.getElementById('wbBankFilter');
    var prevBankVal = bankSelect.value || 'all';
    bankSelect.textContent = '';
    var optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = '全部所属题库 (' + allWb.length + ')';
    bankSelect.appendChild(optAll);

    for (var b = 0; b < state.banks.length; b++) {
      var bId = state.banks[b].bankId;
      var cnt = allWb.filter(function (x) { return x.q.bankId === bId; }).length;
      if (cnt > 0) {
        var bo = document.createElement('option');
        bo.value = bId;
        bo.textContent = state.banks[b].title + ' (' + cnt + ')';
        bankSelect.appendChild(bo);
      }
    }
    bankSelect.value = prevBankVal;
    if (!bankSelect.value) bankSelect.value = 'all';

    // 2. 顶部错题随机抽练自适应档位（默认同样隔离证明题）
    renderWbDrillLauncher(allWb);

    // 3. 阅读模式与批量删除按钮同步
    var revealBtn = document.getElementById('wbToggleRevealModeBtn');
    revealBtn.textContent = state.prefs.wbRevealAll
      ? '📖 当前：展开背诵模式（点击切换遮罩自测）'
      : '🙈 当前：遮罩自测模式（点击切换展开背诵）';

    var batchBtn = document.getElementById('wbToggleBatchModeBtn');
    batchBtn.textContent = state.wbBatchMode ? '取消批量选择' : '☑ 批量选择删除';
    document.getElementById('wbSelectAllVisibleBtn').style.display = state.wbBatchMode ? 'inline-flex' : 'none';
    var delSelBtn = document.getElementById('wbDeleteSelectedBtn');
    delSelBtn.style.display = state.wbBatchMode ? 'inline-flex' : 'none';

    // 4. 多维过滤与排序（确保渲染、全选当前列表与批量删除严格共用同一份可见列表）
    var filtered = getFilteredWrongBookEntries(allWb);
    var visibleKeySet = Object.create(null);
    for (var vk = 0; vk < filtered.length; vk++) visibleKeySet[filtered[vk].q.key] = true;

    var selectedCount = Object.keys(state.wbSelectedKeys).filter(function (k) {
      return state.wbSelectedKeys[k] && visibleKeySet[k] && state.stats[k] && state.stats[k].inWrongBook;
    }).length;
    delSelBtn.textContent = '移出所选 (' + selectedCount + ')';

    // 5. 渲染列表
    var listWrap = document.getElementById('wrongBookListContainer');
    listWrap.textContent = '';

    if (allWb.length === 0) {
      var emptyCard = document.createElement('div');
      emptyCard.className = 'card';
      emptyCard.style.textAlign = 'center';
      emptyCard.style.padding = '44px 20px';
      emptyCard.textContent = '🎉 错题本目前是空的！累计 2 次未掌握的题目会自动收入此处，做题时也可点右上角星标手动加入。';
      listWrap.appendChild(emptyCard);
      return;
    }

    if (filtered.length === 0) {
      var noMatch = document.createElement('div');
      noMatch.className = 'card';
      noMatch.style.textAlign = 'center';
      noMatch.textContent = '没有符合当前筛选条件的错题。';
      listWrap.appendChild(noMatch);
      return;
    }

    for (var f = 0; f < filtered.length; f++) {
      listWrap.appendChild(buildWrongBookCard(filtered[f], f + 1));
    }
  }

  function renderWbDrillLauncher(allWb) {
    var drillBox = document.getElementById('wbDrillBox');
    if (allWb.length === 0) {
      drillBox.style.display = 'none';
      return;
    }
    drillBox.style.display = 'flex';

    var proofMode = document.getElementById('wbDrillProofSelect').value;
    var pool = allWb.map(function (x) { return x.q; }).filter(function (q) {
      if (proofMode === 'no_proof') return q.kind !== 'proof';
      if (proofMode === 'only_proof') return q.kind === 'proof';
      return true;
    });

    var tiers = computeAdaptiveTiers(pool.length);
    var resolved = resolveSelectedTierCount(tiers, state.prefs.wbDrillTier);

    var pillsWrap = document.getElementById('wbDrillTierPills');
    pillsWrap.textContent = '';

    for (var i = 0; i < tiers.length; i++) {
      (function (tObj) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'choice-pill' + (tObj.value === resolved.value ? ' selected' : '');
        b.style.padding = '6px 12px';
        b.style.fontSize = '13.5px';
        b.textContent = tObj.label;
        b.onclick = function () {
          state.prefs.wbDrillTier = tObj.value;
          renderWbDrillLauncher(allWb);
        };
        pillsWrap.appendChild(b);
      })(tiers[i]);
    }

    var startBtn = document.getElementById('startWbDrillBtn');
    if (pool.length === 0) {
      startBtn.disabled = true;
      startBtn.textContent = '该题型无错题';
    } else {
      startBtn.disabled = false;
      startBtn.textContent = '开始抽练 (' + resolved.count + ' 题)';
      startBtn.onclick = function () {
        var drawn = sampleQuestionsRandomly(pool, resolved.count, false);
        startQuizSession(drawn, '错题本随机抽练', {
          source: 'wrongbook',
          proofMode: proofMode,
          tierPref: state.prefs.wbDrillTier,
          modeLabel: '错题本随机抽练'
        });
      };
    }
  }

  function buildWrongBookCard(entry, seqNum) {
    var q = entry.q;
    var rec = entry.rec;
    var card = document.createElement('div');
    card.className = 'wb-item-card';

    // 卡片头部
    var header = document.createElement('div');
    header.className = 'q-card-header';

    var left = document.createElement('div');
    left.className = 'q-tags-left';

    if (state.wbBatchMode) {
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.style.width = '18px';
      cb.style.height = '18px';
      cb.checked = !!state.wbSelectedKeys[q.key];
      cb.onchange = function () {
        state.wbSelectedKeys[q.key] = cb.checked;
        renderWrongBookView();
      };
      left.appendChild(cb);
    }

    var tBadge = document.createElement('span');
    tBadge.className = 'q-type-badge' + (q.kind === 'proof' ? ' proof' : (q.mode === 'multiple' ? ' multi' : ''));
    tBadge.textContent = q.kind === 'proof' ? '证明题' : (q.mode === 'multiple' ? '多选题' : (q.originType === '判断题' ? '判断题' : '单选题'));
    left.appendChild(tBadge);

    var bTag = document.createElement('span');
    bTag.className = 'q-origin-tag';
    bTag.textContent = q.bankTitle + (q.sourceRef ? (' · ' + q.sourceRef) : '');
    left.appendChild(bTag);

    var reasonTag = document.createElement('span');
    reasonTag.className = 'q-streak-tag';
    reasonTag.textContent = (rec.wrongReason === 'manual' ? '手动加入' : '自动入本') + ' · 累计未掌握 ' + rec.totalWrong + ' 次';
    left.appendChild(reasonTag);

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-danger no-print';
    delBtn.textContent = '移出错题本';
    delBtn.onclick = function () {
      removeSingleFromWrongBook(q.key, true);
      renderWrongBookView();
    };

    header.appendChild(left);
    header.appendChild(delBtn);
    card.appendChild(header);

    // 题干
    var stem = document.createElement('div');
    stem.className = 'q-stem';
    stem.style.marginBottom = '14px';
    window.MathRenderer.renderRichText(stem, seqNum + '. ' + q.stem);
    card.appendChild(stem);

    var isRevealed = state.prefs.wbRevealAll || !!state.wbLocalReveal[q.key];

    // 选项展示（遮罩自测态下可直接点选试做！）
    if (q.kind === 'choice') {
      var optsList = document.createElement('div');
      optsList.className = 'options-list';
      optsList.style.marginBottom = '10px';
      var correctSet = {};
      for (var c = 0; c < q.correctOptionIds.length; c++) correctSet[q.correctOptionIds[c]] = true;
      var pickedId = state.wbLocalReveal[q.key + '__pick'] || '';

      for (var i = 0; i < q.options.length; i++) {
        (function (opt) {
          var oDiv = document.createElement('button');
          oDiv.type = 'button';
          var cls = 'option-item';
          if (isRevealed) {
            cls += ' locked';
            if (correctSet[opt.id]) cls += ' state-correct';
            else if (pickedId === opt.id) cls += ' state-wrong';
          }
          oDiv.className = cls;

          var kEl = document.createElement('span');
          kEl.className = 'option-key';
          kEl.textContent = opt.id;
          var tEl = document.createElement('span');
          tEl.className = 'option-text';
          window.MathRenderer.appendRichContent(tEl, opt.text);

          oDiv.appendChild(kEl);
          oDiv.appendChild(tEl);

          if (!isRevealed) {
            oDiv.onclick = function () {
              state.wbLocalReveal[q.key] = true;
              state.wbLocalReveal[q.key + '__pick'] = opt.id;
              renderWrongBookView();
            };
          }
          optsList.appendChild(oDiv);
        })(q.options[i]);
      }
      card.appendChild(optsList);
    }

    if (!isRevealed) {
      var showBtn = document.createElement('button');
      showBtn.type = 'button';
      showBtn.className = 'wb-mask-toggle-btn no-print';
      showBtn.textContent = '👁 展开答案与详细解析';
      showBtn.onclick = function () {
        state.wbLocalReveal[q.key] = true;
        renderWrongBookView();
      };
      card.appendChild(showBtn);
    } else {
      var expBox = document.createElement('div');
      expBox.className = 'explanation-panel';
      expBox.style.marginTop = '10px';

      if (q.kind === 'choice') {
        var ansLine = document.createElement('div');
        ansLine.className = 'exp-summary-bar';
        var ansTxt = document.createElement('span');
        ansTxt.className = 'ans-correct-text';
        ansTxt.style.fontWeight = '700';
        ansTxt.textContent = '正确答案：' + q.correctOptionIds.join('');
        ansLine.appendChild(ansTxt);

        if (!state.prefs.wbRevealAll) {
          var hideBtn = document.createElement('button');
          hideBtn.type = 'button';
          hideBtn.className = 'text-link-btn no-print';
          hideBtn.textContent = '收起解析';
          hideBtn.onclick = function () {
            delete state.wbLocalReveal[q.key];
            delete state.wbLocalReveal[q.key + '__pick'];
            renderWrongBookView();
          };
          ansLine.appendChild(hideBtn);
        }
        expBox.appendChild(ansLine);

        var bodyDiv = document.createElement('div');
        window.MathRenderer.renderStructuredExplanation(bodyDiv, q.explanation);
        expBox.appendChild(bodyDiv);
      } else {
        if (!state.prefs.wbRevealAll) {
          var topRow = document.createElement('div');
          topRow.style.textAlign = 'right';
          topRow.style.marginBottom = '6px';
          var hBtn = document.createElement('button');
          hBtn.type = 'button';
          hBtn.className = 'text-link-btn no-print';
          hBtn.textContent = '收起证明过程';
          hBtn.onclick = function () {
            delete state.wbLocalReveal[q.key];
            renderWrongBookView();
          };
          topRow.appendChild(hBtn);
          expBox.appendChild(topRow);
        }
        var pBody = document.createElement('div');
        renderProofSolutionBlocks(pBody, q);
        expBox.appendChild(pBody);
      }

      if (rec.note) {
        var noteShow = document.createElement('div');
        noteShow.className = 'note-box';
        noteShow.textContent = '✏️ 我的笔记：' + rec.note;
        expBox.appendChild(noteShow);
      }
      card.appendChild(expBox);
    }

    return card;
  }

  /* ========================================================================
     增量题库导入、汇总导出 _catalog.js 与个人存档备份
     ======================================================================== */
  function handleBankFilesImport(fileList) {
    if (!fileList || fileList.length === 0) return;
    var files = Array.prototype.slice.call(fileList);
    var loadedCount = 0;
    var totalQAdded = 0;
    var pending = files.length;

    files.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function (e) {
        try {
          var parsed = parseBankJsonSafely(e.target.result);
          var norm = normalizeAndValidateBank(parsed, file.name, 'imported');
          // 若网页导入的新文件与已有不同文件撞了 bankId，自动消歧避免误覆盖已有题库
          for (var ex = 0; ex < state.banks.length; ex++) {
            if (state.banks[ex].bankId === norm.bankId && state.banks[ex].fileName !== file.name) {
              var disId = norm.bankId + '__' + shortHash(file.name);
              norm = normalizeAndValidateBank(parsed, file.name, 'imported', disId);
              break;
            }
          }
          parsed.bankId = norm.bankId;
          saveExtraBankToIDB({
            bankId: norm.bankId,
            fileName: file.name,
            bank: parsed
          });
          // 合并进内存
          var existingIdx = -1;
          for (var i = 0; i < state.banks.length; i++) {
            if (state.banks[i].bankId === norm.bankId) { existingIdx = i; break; }
          }
          if (existingIdx !== -1) state.banks[existingIdx] = norm;
          else {
            state.banks.push(norm);
            if (state.prefs.selectedBankIds.indexOf(norm.bankId) === -1) {
              state.prefs.selectedBankIds.push(norm.bankId);
            }
          }
          disambiguateDuplicateBankTitles(state.banks);
          for (var q = 0; q < norm.questions.length; q++) {
            state.questionMap[norm.questions[q].key] = norm.questions[q];
          }
          loadedCount++;
          totalQAdded += norm.questions.length;
        } catch (err) {
          showToast('❌ 导入失败 [' + file.name + ']：' + err.message);
        }
        pending--;
        if (pending === 0 && loadedCount > 0) {
          savePrefs();
          renderHomeView();
          showToast('✓ 成功导入 ' + loadedCount + ' 套题库（共 ' + totalQAdded + ' 题）');
          document.getElementById('dataManageModal').classList.remove('open');
        }
      };
      reader.readAsText(file, 'UTF-8');
    });
  }

  function downloadBlobFile(content, filename, mimeType) {
    var blob = new Blob([content], { type: mimeType || 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function exportCatalogJsFile() {
    var payload = state.banks.map(function (b) {
      return {
        fileName: b.fileName,
        bank: b.rawObject
      };
    });
    var jsonPart = JSON.stringify(payload, null, 2).replace(/<\//g, '<\\/');
    var jsContent = '/* 自动生成的题库目录汇总文件 - 放入 banks/ 目录即可供 index.html 免服务器直读 */\n' +
      'window.__PORTABLE_QUIZ_CATALOG__ = ' + jsonPart + ';\n';
    downloadBlobFile(jsContent, '_catalog.js', 'application/javascript;charset=utf-8');
    showToast('✓ 已下载 _catalog.js，放入 banks 文件夹即可直接打包发给他人');
  }

  function exportUserProgressBackup() {
    var backup = {
      backupFormat: 'portable-quiz-backup-v1',
      exportedAt: new Date().toISOString(),
      stats: state.stats,
      prefs: state.prefs
    };
    var dateTag = new Date().toISOString().slice(0, 10);
    downloadBlobFile(JSON.stringify(backup, null, 2), '刷题与错题本备份_' + dateTag + '.json');
    showToast('✓ 已导出错题本与学习记录存档');
  }

  function importUserProgressBackup(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var data = JSON.parse(String(e.target.result || '').replace(/^\uFEFF/, ''));
        if (!data || !data.stats || typeof data.stats !== 'object' || Array.isArray(data.stats)) {
          throw new Error('不是有效的学习备份文件');
        }
        var cleanStats = {};
        for (var k in data.stats) {
          if (Object.prototype.hasOwnProperty.call(data.stats, k) && isSafeKey(k)) {
            var item = data.stats[k];
            if (item && typeof item === 'object') {
              cleanStats[k] = {
                attempts: Number(item.attempts) || 0,
                rightCount: Number(item.rightCount) || 0,
                wrongStreak: Number(item.wrongStreak) || 0,
                totalWrong: Number(item.totalWrong) || 0,
                inWrongBook: !!item.inWrongBook,
                wrongReason: item.wrongReason === 'manual' ? 'manual' : (item.inWrongBook ? 'auto' : ''),
                addedAt: Number(item.addedAt) || 0,
                note: String(item.note || '')
              };
            }
          }
        }
        state.stats = cleanStats;
        saveStats();
        updateHeaderCounters();
        renderHomeView();
        if (document.getElementById('view-wrongbook').classList.contains('active')) {
          renderWrongBookView();
        } else if (document.getElementById('view-quiz').classList.contains('active') && state.session) {
          renderActiveQuestion();
        }
        document.getElementById('dataManageModal').classList.remove('open');
        showToast('✓ 成功恢复错题本与学习记录');
      } catch (err) {
        showToast('❌ 恢复失败：' + err.message);
      }
    };
    reader.readAsText(file, 'UTF-8');
  }

  /* ========================================================================
     通用弹窗、Toast 与键盘快捷键绑定
     ======================================================================== */
  function openConfirmDialog(title, message, onConfirm) {
    document.getElementById('confirmDialogTitle').textContent = title;
    document.getElementById('confirmDialogMessage').textContent = message;
    state.confirmCallback = onConfirm;
    document.getElementById('confirmDialogModal').classList.add('open');
  }

  function showToast(msg, undoFn) {
    var stack = document.getElementById('toastStack');
    stack.textContent = '';
    if (state.undoTimer) clearTimeout(state.undoTimer);

    var el = document.createElement('div');
    el.className = 'toast-msg';
    var span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);

    if (typeof undoFn === 'function') {
      var uBtn = document.createElement('button');
      uBtn.type = 'button';
      uBtn.className = 'toast-undo-btn';
      uBtn.textContent = '撤回';
      uBtn.onclick = function () {
        if (state.undoTimer) clearTimeout(state.undoTimer);
        stack.textContent = '';
        undoFn();
      };
      el.appendChild(uBtn);
    }

    stack.appendChild(el);
    state.undoTimer = setTimeout(function () {
      stack.textContent = '';
    }, undoFn ? 4500 : 2600);
  }

  function bindEvents() {
    document.getElementById('brandHomeBtn').onclick = function () { switchView('view-home'); };
    document.getElementById('navHomeBtn').onclick = function () { switchView('view-home'); };
    document.getElementById('navQuizBtn').onclick = function () {
      if (state.session) switchView('view-quiz');
    };
    document.getElementById('navWrongBookBtn').onclick = function () { switchView('view-wrongbook'); };

    // 主题与字号
    document.getElementById('cycleThemeBtn').onclick = function () {
      var order = ['light', 'warm', 'dark'];
      var next = order[(order.indexOf(state.prefs.theme) + 1) % order.length];
      state.prefs.theme = next;
      applyAppearance();
      savePrefs();
    };
    document.getElementById('cycleFontBtn').onclick = function () {
      var order = ['md', 'lg', 'sm'];
      var next = order[(order.indexOf(state.prefs.fontSize) + 1) % order.length];
      state.prefs.fontSize = next;
      applyAppearance();
      savePrefs();
    };

    // 首页操作
    document.getElementById('selectAllBanksBtn').onclick = function () {
      state.prefs.selectedBankIds = state.banks.map(function (b) { return b.bankId; });
      savePrefs();
      renderHomeView();
    };
    document.getElementById('toggleSmartWeight').onchange = function (e) {
      state.prefs.smartWeight = e.target.checked;
      savePrefs();
    };
    document.getElementById('toggleShuffleOptions').onchange = function (e) {
      state.prefs.shuffleOptions = e.target.checked;
      savePrefs();
    };
    document.getElementById('toggleAutoNext').onchange = function (e) {
      state.prefs.autoNext = e.target.checked;
      if (!e.target.checked) clearAutoNextTimer();
      document.getElementById('quizInlineAutoNext').checked = e.target.checked;
      savePrefs();
    };
    document.getElementById('quizInlineAutoNext').onchange = function (e) {
      state.prefs.autoNext = e.target.checked;
      if (!e.target.checked) clearAutoNextTimer();
      document.getElementById('toggleAutoNext').checked = e.target.checked;
      savePrefs();
    };

    document.getElementById('startQuizMainBtn').onclick = function () {
      var pool = getFilteredDrawPool();
      var tiers = computeAdaptiveTiers(pool.length);
      var resolved = resolveSelectedTierCount(tiers, state.prefs.selectedTier);
      if (resolved.count <= 0) return;

      var drawn = sampleQuestionsRandomly(pool, resolved.count, state.prefs.smartWeight);
      var modeLabel = state.prefs.proofMode === 'only_proof'
        ? '证明题专项随机'
        : (state.prefs.proofMode === 'mixed' ? '全题型混合随机' : '随机抽题');
      startQuizSession(drawn, modeLabel, {
        source: 'home',
        bankIds: (state.prefs.selectedBankIds || []).slice(),
        proofMode: state.prefs.proofMode,
        scopedCats: (state.prefs.selectedScopedCats || ['all']).slice(),
        originTypes: (state.prefs.selectedOriginTypes || ['all']).slice(),
        tierPref: state.prefs.selectedTier,
        smartWeight: state.prefs.smartWeight,
        modeLabel: modeLabel
      });
    };

    // 答题页操作
    document.getElementById('qToggleWrongBookBtn').onclick = function () {
      if (!state.session) return;
      var qKey = state.session.items[state.session.currentIndex].question.key;
      toggleWrongBookForQuestion(qKey);
    };
    document.getElementById('dontKnowBtn').onclick = triggerDontKnowChoice;
    document.getElementById('submitMultiBtn').onclick = function () {
      if (!state.session) return;
      judgeChoiceItem(state.session.items[state.session.currentIndex]);
    };
    document.getElementById('prevQuestionBtn').onclick = goPrevQuestion;
    document.getElementById('nextQuestionBtn').onclick = goNextQuestion;
    document.getElementById('finishQuizEarlyBtn').onclick = showSessionSummary;

    // 结算页按钮：严格按发起本轮时的快照重建题池重抽（兼容错题本抽练与主页抽题）
    document.getElementById('drawAnotherSameRoundBtn').onclick = function () {
      var cfg = state.lastSessionConfig;
      var pool = [];
      var tierPref = state.prefs.selectedTier;
      var useSmart = state.prefs.smartWeight;
      var label = '随机抽题';

      if (cfg && cfg.source === 'wrongbook') {
        pool = getAllWrongBookQuestions().map(function (x) { return x.q; }).filter(function (q) {
          if (cfg.proofMode === 'no_proof') return q.kind !== 'proof';
          if (cfg.proofMode === 'only_proof') return q.kind === 'proof';
          return true;
        });
        tierPref = cfg.tierPref;
        useSmart = false;
        label = cfg.modeLabel || '错题本随机抽练';
      } else if (cfg && cfg.source === 'home') {
        var bSet = Object.create(null);
        for (var bi = 0; bi < cfg.bankIds.length; bi++) bSet[cfg.bankIds[bi]] = true;
        for (var b = 0; b < state.banks.length; b++) {
          if (bSet[state.banks[b].bankId]) pool = pool.concat(state.banks[b].questions);
        }
        pool = pool.filter(function (q) {
          if (cfg.proofMode === 'no_proof') return q.kind !== 'proof';
          if (cfg.proofMode === 'only_proof') return q.kind === 'proof';
          return true;
        });
        if (cfg.scopedCats && cfg.scopedCats.indexOf('all') === -1) {
          var cSet = Object.create(null);
          for (var sci = 0; sci < cfg.scopedCats.length; sci++) cSet[cfg.scopedCats[sci]] = true;
          pool = pool.filter(function (q) { return !!cSet[makeKey(q.bankId, q.category)]; });
        }
        if (cfg.proofMode !== 'only_proof' && cfg.originTypes.indexOf('all') === -1) {
          var oSet = Object.create(null);
          for (var oi = 0; oi < cfg.originTypes.length; oi++) oSet[cfg.originTypes[oi]] = true;
          pool = pool.filter(function (q) { return q.kind === 'proof' || !!oSet[q.originType]; });
        }
        tierPref = cfg.tierPref;
        useSmart = cfg.smartWeight;
        label = cfg.modeLabel || '随机抽题';
      } else {
        pool = getFilteredDrawPool();
      }

      if (pool.length === 0) {
        showToast('原范围内已无可抽取的题目');
        switchView('view-home');
        return;
      }
      var tiers = computeAdaptiveTiers(pool.length);
      var resolved = resolveSelectedTierCount(tiers, tierPref);
      var drawn = sampleQuestionsRandomly(pool, resolved.count, useSmart);
      startQuizSession(drawn, label, cfg);
    };
    document.getElementById('goWrongBookFromSummaryBtn').onclick = function () { switchView('view-wrongbook'); };
    document.getElementById('backHomeFromSummaryBtn').onclick = function () { switchView('view-home'); };

    // 错题本控件
    document.getElementById('wbDrillProofSelect').onchange = function () { renderWrongBookView(); };
    document.getElementById('wbSearchInput').oninput = function () { renderWrongBookView(); };
    document.getElementById('wbBankFilter').onchange = function () { renderWrongBookView(); };
    document.getElementById('wbKindFilter').onchange = function () { renderWrongBookView(); };
    document.getElementById('wbSourceFilter').onchange = function () { renderWrongBookView(); };
    document.getElementById('wbSortSelect').onchange = function () { renderWrongBookView(); };

    document.getElementById('wbToggleRevealModeBtn').onclick = function () {
      state.prefs.wbRevealAll = !state.prefs.wbRevealAll;
      savePrefs();
      renderWrongBookView();
    };
    document.getElementById('wbPrintBtn').onclick = function () {
      window.print();
    };
    document.getElementById('wbToggleBatchModeBtn').onclick = function () {
      state.wbBatchMode = !state.wbBatchMode;
      state.wbSelectedKeys = {};
      renderWrongBookView();
    };
    document.getElementById('wbSelectAllVisibleBtn').onclick = function () {
      var visible = getFilteredWrongBookEntries(getAllWrongBookQuestions());
      for (var i = 0; i < visible.length; i++) state.wbSelectedKeys[visible[i].q.key] = true;
      renderWrongBookView();
    };
    document.getElementById('wbDeleteSelectedBtn').onclick = function () {
      var visible = getFilteredWrongBookEntries(getAllWrongBookQuestions());
      var visSet = Object.create(null);
      for (var v = 0; v < visible.length; v++) visSet[visible[v].q.key] = true;
      var keys = Object.keys(state.wbSelectedKeys).filter(function (k) {
        return state.wbSelectedKeys[k] && visSet[k] && state.stats[k] && state.stats[k].inWrongBook;
      });
      if (keys.length === 0) {
        showToast('请先在当前列表中勾选要移出的错题');
        return;
      }
      for (var i = 0; i < keys.length; i++) {
        removeSingleFromWrongBook(keys[i], false);
      }
      state.wbSelectedKeys = {};
      state.wbBatchMode = false;
      renderWrongBookView();
      showToast('✓ 已批量移出 ' + keys.length + ' 道错题');
    };
    document.getElementById('wbClearAllBtn').onclick = function () {
      var allWb = getAllWrongBookQuestions();
      var rawCount = 0;
      for (var sk in state.stats) {
        if (Object.prototype.hasOwnProperty.call(state.stats, sk) && state.stats[sk] && state.stats[sk].inWrongBook) {
          rawCount++;
        }
      }
      if (allWb.length === 0 && rawCount === 0) {
        showToast('错题本已经是空的');
        return;
      }
      openConfirmDialog('清空错题本', '确定要清空错题本中的全部 ' + Math.max(allWb.length, rawCount) + ' 道题目吗？清空后各题的连续错误计数将归零。', function () {
        for (var k in state.stats) {
          if (Object.prototype.hasOwnProperty.call(state.stats, k) && state.stats[k] && state.stats[k].inWrongBook) {
            state.stats[k].inWrongBook = false;
            state.stats[k].wrongStreak = 0;
            state.stats[k].wrongReason = '';
          }
        }
        saveStats();
        updateHeaderCounters();
        state.wbSelectedKeys = {};
        state.wbBatchMode = false;
        renderWrongBookView();
        showToast('✓ 已清空全部错题本');
      });
    };

    // 题库与存档模态框
    var dataModal = document.getElementById('dataManageModal');
    document.getElementById('openDataModalBtn').onclick = function () { dataModal.classList.add('open'); };
    document.getElementById('openImportQuickBtn').onclick = function () { dataModal.classList.add('open'); };
    document.getElementById('closeDataModalBtn').onclick = function () { dataModal.classList.remove('open'); };
    dataModal.onclick = function (e) { if (e.target === dataModal) dataModal.classList.remove('open'); };

    var dropZone = document.getElementById('jsonBankDropZone');
    var fileInput = document.getElementById('jsonBankFileInput');
    dropZone.onclick = function () { fileInput.click(); };
    fileInput.onchange = function (e) {
      handleBankFilesImport(e.target.files);
      fileInput.value = '';
    };
    dropZone.ondragover = function (e) { e.preventDefault(); };
    dropZone.ondrop = function (e) {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files) {
        handleBankFilesImport(e.dataTransfer.files);
      }
    };

    document.getElementById('downloadCatalogJsBtn').onclick = exportCatalogJsFile;
    document.getElementById('clearImportedBanksBtn').onclick = function () {
      clearExtraBanksInIDB(function () {
        var catalogRaw = Array.isArray(window.__PORTABLE_QUIZ_CATALOG__) ? window.__PORTABLE_QUIZ_CATALOG__ : [];
        rebuildQuestionRegistry(catalogRaw, []);
        state.session = null;
        document.getElementById('navQuizBtn').style.display = 'none';
        switchView('view-home');
        showToast('已清除网页临时导入的题库，恢复为目录内置题库');
      });
    };

    document.getElementById('exportProgressBtn').onclick = exportUserProgressBackup;
    var backupInput = document.getElementById('progressBackupInput');
    document.getElementById('importProgressBtn').onclick = function () { backupInput.click(); };
    backupInput.onchange = function (e) {
      if (e.target.files && e.target.files[0]) importUserProgressBackup(e.target.files[0]);
      backupInput.value = '';
    };

    document.getElementById('resetAllStatsBtn').onclick = function () {
      openConfirmDialog('重置全部刷题数据', '确定要清空所有题目的练习记录、错误计数、个人笔记与错题本吗？此操作不可撤销。', function () {
        state.stats = {};
        saveStats();
        state.session = null;
        document.getElementById('navQuizBtn').style.display = 'none';
        dataModal.classList.remove('open');
        switchView('view-home');
        showToast('✓ 已重置全部练习数据与错题本');
      });
    };

    // 确认对话框
    var confirmModal = document.getElementById('confirmDialogModal');
    document.getElementById('confirmDialogCancelBtn').onclick = function () {
      confirmModal.classList.remove('open');
      state.confirmCallback = null;
    };
    document.getElementById('confirmDialogOkBtn').onclick = function () {
      confirmModal.classList.remove('open');
      if (typeof state.confirmCallback === 'function') {
        var fn = state.confirmCallback;
        state.confirmCallback = null;
        fn();
      }
    };

    // 键盘快捷键（在答题页且未聚焦输入框时生效）
    document.addEventListener('keydown', function (e) {
      if (!document.getElementById('view-quiz').classList.contains('active') || !state.session) return;
      var tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (document.querySelector('.modal-backdrop.open')) return;

      var item = state.session.items[state.session.currentIndex];
      var key = e.key.toUpperCase();

      if (key === 'ARROWLEFT') {
        e.preventDefault();
        goPrevQuestion();
        return;
      }
      if (key === 'ARROWRIGHT') {
        e.preventDefault();
        goNextQuestion();
        return;
      }
      if (key === 'S') {
        e.preventDefault();
        toggleWrongBookForQuestion(item.question.key);
        return;
      }
      if (key === 'H' && item.status === 'unanswered' && item.question.kind === 'choice') {
        e.preventDefault();
        triggerDontKnowChoice();
        return;
      }
      if ((key === 'ENTER' || key === ' ') && item.question.kind === 'choice') {
        e.preventDefault();
        if (item.status === 'unanswered' && item.question.mode === 'multiple') {
          judgeChoiceItem(item);
        } else if (item.status !== 'unanswered') {
          goNextQuestion();
        }
        return;
      }

      // A~H 或 1~8 选择选项
      if (item.status === 'unanswered' && item.question.kind === 'choice') {
        var letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
        var optIdx = letters.indexOf(key);
        if (optIdx === -1 && key >= '1' && key <= '8') {
          optIdx = parseInt(key, 10) - 1;
        }
        if (optIdx >= 0 && optIdx < item.displayOptions.length) {
          e.preventDefault();
          onChoiceOptionClick(item.displayOptions[optIdx].origId);
        }
      }
    });
  }

  /* ========================================================================
     启动引导
     ======================================================================== */
  function initApp() {
    loadPersistedData();
    applyAppearance();
    bindEvents();

    var catalogEntries = Array.isArray(window.__PORTABLE_QUIZ_CATALOG__)
      ? window.__PORTABLE_QUIZ_CATALOG__
      : [];

    loadExtraBanksFromIDB(function (idbEntries) {
      rebuildQuestionRegistry(catalogEntries, idbEntries);
      renderHomeView();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();
