/*
 * notif-import.js — 카드 앱 알림 가져오기 (가계부 PWA용)
 *
 * 흐름:
 *   1) iOS 27 단축어 '앱 알림' 자동화가 KB Pay / 우리WON카드 알림을 받을 때마다
 *      '나의 iPhone' 안의 텍스트 파일(가계부_알림.txt)에 한 덩어리씩 추가한다.
 *   2) 가계부 앱의 [알림 가져오기] 버튼으로 그 파일을 고르면,
 *      아직 안 들어간 알림만 골라 분석해서 넘겨준다. (같은 파일을 여러 번 골라도 중복 없음)
 *
 * 서버·네트워크 통신 없음. 모든 처리는 폰 안에서만 일어난다.
 *
 * 사용 예 (기존 앱 코드에서):
 *   <script src="notif-import.js"></script>
 *   NotifImport.attachButton(document.querySelector('#importNotifBtn'), {
 *     parse: myParseNotification,          // 지금 쓰는 알림 문구 분석 함수 (없으면 기본 분석기 사용)
 *     onEntries: (entries, summary) => {   // 새로 들어갈 내역들
 *       entries.forEach(e => addTransaction(e));
 *       alert(`새 내역 ${summary.added}건, 중복 ${summary.skipped}건, 분석 실패 ${summary.failed}건`);
 *     },
 *   });
 */
(function (global) {
  'use strict';

  var SEP = '---가계부---';
  var SEEN_KEY = 'notifImport.seen.v1';
  var SEEN_MAX = 5000;

  // ---------- 파일 내용 → 알림 덩어리 ----------
  function splitBlocks(text) {
    var blocks = [];
    var parts = String(text || '').replace(/\r\n?/g, '\n').split(SEP);
    for (var i = 0; i < parts.length; i++) {
      var raw = parts[i].trim();
      if (!raw) continue;
      var block = { time: '', app: '', title: '', body: '', raw: raw };
      var lines = raw.split('\n');
      var inBody = false;
      var bodyLines = [];
      for (var j = 0; j < lines.length; j++) {
        var line = lines[j];
        if (inBody) { bodyLines.push(line); continue; }
        var m = line.match(/^\s*(시각|앱|제목|내용)\s*:\s?(.*)$/);
        if (!m) { bodyLines.push(line); inBody = true; continue; }
        if (m[1] === '시각') block.time = m[2].trim();
        else if (m[1] === '앱') block.app = m[2].trim();
        else if (m[1] === '제목') block.title = m[2].trim();
        else { bodyLines.push(m[2]); inBody = true; }
      }
      block.body = bodyLines.join('\n').trim();
      blocks.push(block);
    }
    return blocks;
  }

  // ---------- 중복 확인용 짧은 해시 (FNV-1a) ----------
  function hash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }
  function blockKey(b) {
    return hash([b.time, b.app, b.title, b.body].join('|'));
  }

  // ---------- 기본 분석기 (지금 쓰시는 분석 함수가 있으면 그걸 쓰세요) ----------
  function toNumber(s) { return Number(String(s).replace(/[^\d]/g, '')) || 0; }

  function defaultParse(block) {
    var text = [block.title, block.body].join('\n');
    var amountMatch = text.match(/([\d,]{1,15})\s*원/);
    if (!amountMatch) return null; // 금액이 없으면 결제 알림이 아님 (광고·공지 등)

    var type = '지출';
    if (/취소/.test(text)) type = '취소';
    else if (/입금|환급|캐시백/.test(text)) type = '입금';

    var card = '';
    var cardMatch = text.match(/(KB\s?국민|국민|우리)\s?카드\s?\(?\d{0,4}\)?/);
    if (cardMatch) card = cardMatch[0].replace(/\s+/g, '');
    else if (/KB/i.test(block.app)) card = 'KB국민카드';
    else if (/우리/.test(block.app)) card = '우리카드';

    // 가맹점: '12/11 14:22' 같은 날짜·시각 줄 다음 줄, 없으면 금액·누적·이름 줄이 아닌 마지막 줄
    var lines = text.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    var merchant = '';
    for (var i = 0; i < lines.length; i++) {
      var dt = lines[i].match(/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}\s*(.*)$/);
      if (dt) { merchant = dt[1] || lines[i + 1] || ''; break; }
    }
    if (!merchant) {
      for (var k = lines.length - 1; k >= 0; k--) {
        var l = lines[k];
        if (/원|누적|승인|카드|\*/.test(l)) continue;
        merchant = l; break;
      }
    }
    merchant = merchant.replace(/누적.*$/, '').trim();

    return {
      date: block.time || '',
      amount: toNumber(amountMatch[1]),
      type: type,
      card: card,
      merchant: merchant,
      memo: '',
      raw: text,
    };
  }

  // ---------- 이미 가져온 알림 기록 (폰 안 localStorage) ----------
  function memoryStore() {
    var set = {};
    return {
      has: function (k) { return !!set[k]; },
      add: function (k) { set[k] = 1; },
      save: function () {},
    };
  }
  function localStore() {
    var list = [];
    try { list = JSON.parse(global.localStorage.getItem(SEEN_KEY) || '[]'); } catch (e) { list = []; }
    var set = {};
    list.forEach(function (k) { set[k] = 1; });
    return {
      has: function (k) { return !!set[k]; },
      add: function (k) { if (!set[k]) { set[k] = 1; list.push(k); } },
      save: function () {
        if (list.length > SEEN_MAX) list = list.slice(list.length - SEEN_MAX);
        try { global.localStorage.setItem(SEEN_KEY, JSON.stringify(list)); } catch (e) {}
      },
    };
  }
  function defaultStore() {
    try { if (global.localStorage) return localStore(); } catch (e) {}
    return memoryStore();
  }

  // ---------- 핵심: 파일 텍스트 → 새 내역 ----------
  // options.parse(block) → 내역 객체 또는 null(결제 알림 아님)
  // options.store       → { has, add, save } (기본: localStorage)
  // options.commit      → false면 '가져옴' 표시를 하지 않음 (미리보기용)
  function importText(text, options) {
    options = options || {};
    var parse = options.parse || defaultParse;
    var store = options.store || defaultStore();
    var blocks = splitBlocks(text);
    var entries = [];
    var keys = [];
    var summary = { total: blocks.length, added: 0, skipped: 0, ignored: 0, failed: 0, failedBlocks: [] };

    blocks.forEach(function (b) {
      var key = blockKey(b);
      if (store.has(key)) { summary.skipped++; return; }
      var entry = null;
      try { entry = parse(b); } catch (e) { entry = undefined; }
      if (entry === undefined) { summary.failed++; summary.failedBlocks.push(b); return; }
      if (!entry) { summary.ignored++; keys.push(key); return; }
      entry.sourceKey = key;
      entries.push(entry);
      keys.push(key);
      summary.added++;
    });

    if (options.commit !== false) {
      keys.forEach(function (k) { store.add(k); });
      store.save();
    }
    return { entries: entries, summary: summary };
  }

  // ---------- 버튼 연결 ----------
  function attachButton(button, options) {
    options = options || {};
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.txt,text/plain';
    input.style.display = 'none';
    document.body.appendChild(input);

    button.addEventListener('click', function () { input.value = ''; input.click(); });
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var result = importText(String(reader.result || ''), options);
        if (typeof options.onEntries === 'function') options.onEntries(result.entries, result.summary);
      };
      reader.readAsText(file, 'utf-8');
    });
    return input;
  }

  // 기록을 지워서 같은 파일을 처음부터 다시 가져오고 싶을 때
  function resetSeen() {
    try { global.localStorage.removeItem(SEEN_KEY); } catch (e) {}
  }

  var api = {
    SEPARATOR: SEP,
    splitBlocks: splitBlocks,
    defaultParse: defaultParse,
    importText: importText,
    attachButton: attachButton,
    resetSeen: resetSeen,
    memoryStore: memoryStore,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.NotifImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
