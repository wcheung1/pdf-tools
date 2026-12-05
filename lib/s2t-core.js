/* =====================================================================
   s2t-core.js — PDF 內文「簡體 → 繁體」就地轉換引擎（100% 前端）
   ---------------------------------------------------------------------
   原理：
     1. 用 pdf-lib 打開 PDF，逐頁攞 content stream（連 Form XObject）。
     2. 自己 tokenize content stream，搵出所有顯示文字嘅 operator
        （Tj / TJ / ' / "），再用該字型嘅 ToUnicode CMap 反查每個
        glyph code 對應嘅 Unicode。
     3. 用 OpenCC 資料做「簡→繁」轉換（詞組優先、長度守恆）。
     4. 只有需要改變嘅字，先至用你提供嘅繁體字型重新輸出；
        其餘所有 bytes（圖片、線條、顏色、位置、拼音、無變化嘅字）
        全部逐 byte 原樣 copy。
     5. 用 TJ 數值補償新舊字寬差異 → 後面嘅字絕對唔會走位。

   依賴：window.PDFLib、window.fontkit、window.S2T_DICT
   ===================================================================== */
(function (root) {
"use strict";

/* ---------- 0. 位元組小工具 ---------- */
const WSSET = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const isWS = c => WSSET.has(c);
const isDelim = c => DELIM.has(c);
const isReg = c => !isWS(c) && !isDelim(c);

function bytesToLatin1(u8, s, e) {
  let out = "";
  const CH = 8192;
  for (let i = s; i < e; i += CH) {
    out += String.fromCharCode.apply(null, u8.subarray(i, Math.min(e, i + CH)));
  }
  return out;
}
function latin1ToBytes(str) {
  const u8 = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0xff;
  return u8;
}
function fmtNum(n) {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e4) / 1e4);
}
/* 去走 subset 前綴：ABCDEF+FZSSJW--GB1-0 → FZSSJW--GB1-0 */
function familyOf(baseFont) {
  return String(baseFont || "").replace(/^[A-Z]{6}\+/, "");
}

/* ---------- 1. Content stream tokenizer ---------- */
function tokenize(u8) {
  const toks = [];
  const n = u8.length;
  let i = 0;
  while (i < n) {
    const c = u8[i];
    if (isWS(c)) { i++; continue; }
    if (c === 0x25) { while (i < n && u8[i] !== 0x0a && u8[i] !== 0x0d) i++; continue; }
    const s = i;
    if (c === 0x2f) {
      i++;
      while (i < n && isReg(u8[i])) i++;
      toks.push({ t: "name", s, e: i, v: bytesToLatin1(u8, s + 1, i) });
      continue;
    }
    if (c === 0x28) {
      i++;
      let depth = 1;
      const bytes = [];
      while (i < n && depth > 0) {
        const b = u8[i];
        if (b === 0x5c) {
          i++;
          if (i >= n) break;
          const e2 = u8[i];
          if (e2 >= 0x30 && e2 <= 0x37) {
            let oct = "", k = 0;
            while (k < 3 && i < n && u8[i] >= 0x30 && u8[i] <= 0x37) { oct += String.fromCharCode(u8[i]); i++; k++; }
            bytes.push(parseInt(oct, 8) & 0xff);
            continue;
          }
          const map = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 };
          if (map[e2] !== undefined) bytes.push(map[e2]);
          else if (e2 === 0x0a) { /* 續行 */ }
          else if (e2 === 0x0d) { if (u8[i + 1] === 0x0a) i++; }
          else bytes.push(e2);
          i++;
          continue;
        }
        if (b === 0x28) depth++;
        else if (b === 0x29) { depth--; if (depth === 0) { i++; break; } }
        if (depth > 0) bytes.push(b);
        i++;
      }
      toks.push({ t: "str", s, e: i, v: Uint8Array.from(bytes) });
      continue;
    }
    if (c === 0x3c && u8[i + 1] === 0x3c) { toks.push({ t: "dictOpen", s, e: i + 2 }); i += 2; continue; }
    if (c === 0x3e && u8[i + 1] === 0x3e) { toks.push({ t: "dictClose", s, e: i + 2 }); i += 2; continue; }
    if (c === 0x3c) {
      i++;
      let hx = "";
      while (i < n && u8[i] !== 0x3e) {
        const ch = String.fromCharCode(u8[i]);
        if (/[0-9a-fA-F]/.test(ch)) hx += ch;
        i++;
      }
      i++;
      if (hx.length & 1) hx += "0";
      const bytes = new Uint8Array(hx.length / 2);
      for (let k = 0; k < bytes.length; k++) bytes[k] = parseInt(hx.substr(k * 2, 2), 16);
      toks.push({ t: "hex", s, e: i, v: bytes });
      continue;
    }
    if (c === 0x5b) { toks.push({ t: "arrOpen", s, e: i + 1 }); i++; continue; }
    if (c === 0x5d) { toks.push({ t: "arrClose", s, e: i + 1 }); i++; continue; }
    if (c === 0x7b || c === 0x7d) { i++; continue; }
    i++;
    while (i < n && isReg(u8[i])) i++;
    const raw = bytesToLatin1(u8, s, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) { toks.push({ t: "num", s, e: i, v: parseFloat(raw) }); continue; }
    if (raw === "BI") {
      // inline image：跳到 EI 為止，中間嘅二進位資料唔可以當 token 解
      let j = i;
      while (j < n - 1 && !(u8[j] === 0x49 && u8[j + 1] === 0x44 &&
             (j === 0 || isWS(u8[j - 1]) || isDelim(u8[j - 1])))) j++;
      j += 2;
      if (j < n && isWS(u8[j])) j++;
      while (j < n - 1) {
        if (u8[j] === 0x45 && u8[j + 1] === 0x49 && isWS(u8[j - 1]) &&
            (j + 2 >= n || isWS(u8[j + 2]) || isDelim(u8[j + 2]))) { j += 2; break; }
        j++;
      }
      toks.push({ t: "inlineImage", s, e: Math.min(j, n) });
      i = Math.min(j, n);
      continue;
    }
    toks.push({ t: "op", s, e: i, v: raw });
  }
  return toks;
}

/* ---------- 2. ToUnicode CMap ---------- */
function parseToUnicode(text) {
  const map = new Map();
  let codeBytes = 2;
  let m;

  const codeRanges = [];
  const csr = /begincodespacerange([\s\S]*?)endcodespacerange/g;
  while ((m = csr.exec(text))) {
    const pairs = m[1].match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g);
    if (pairs) {
      for (const pr of pairs) {
        const mm = pr.match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/);
        if (!mm) continue;
        const b = Math.max(1, Math.round(mm[1].length / 2));
        codeRanges.push({ lo: parseInt(mm[1], 16), hi: parseInt(mm[2], 16), bytes: b });
      }
    }
    const hexes = m[1].match(/<([0-9a-fA-F]+)>/g);
    if (hexes && hexes.length) codeBytes = Math.max(1, Math.round(hexes[0].replace(/[<>]/g, "").length / 2));
  }

  const utf16beToStr = h => {
    let s = "";
    for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.substr(i, 4), 16));
    return s;
  };

  const bfc = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bfc.exec(text))) {
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g;
    let p;
    while ((p = re.exec(m[1]))) map.set(parseInt(p[1], 16), utf16beToStr(p[2]));
  }

  const bfr = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfr.exec(text))) {
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([\s\S]*?)\])/g;
    let p;
    while ((p = re.exec(m[1]))) {
      const lo = parseInt(p[1], 16), hi = parseInt(p[2], 16);
      if (p[3] !== undefined) {
        const base = p[3];
        const head = base.slice(0, -4);
        const tail = parseInt(base.slice(-4), 16);
        for (let c = lo; c <= hi && c - lo < 65536; c++) {
          map.set(c, utf16beToStr(head + (tail + (c - lo)).toString(16).padStart(4, "0")));
        }
      } else if (p[4] !== undefined) {
        const items = p[4].match(/<([0-9a-fA-F]*)>/g) || [];
        for (let k = 0; k < items.length && lo + k <= hi; k++) {
          map.set(lo + k, utf16beToStr(items[k].replace(/[<>]/g, "")));
        }
      }
    }
  }
  return { map, codeBytes, codeRanges };
}

/* 安全 lookup：唔存在／型別唔啱就返回 null，唔會 throw */
function look(P, dict, name, Type) {
  if (!dict || !dict.lookupMaybe) return null;
  try {
    const v = Type ? dict.lookupMaybe(P.PDFName.of(name), Type) : dict.lookup(P.PDFName.of(name));
    return v === undefined ? null : v;
  } catch (e) { return null; }
}


/* ---------- 2b. 冇 ToUnicode 時嘅解碼 fallback ----------
   有啲中文 PDF（尤其大陸教科書）嘅字型冇 ToUnicode 對照表。
   兩條後路：
     ① 字型係 Adobe-GB1 排序 → CID 本身就係標準編號，
        用 Adobe 官方 UniGB-UCS2-H 反查（lib/s2t-cid-gb1.js）。
     ② 字型程式（FontFile2）自己有 cmap 表 → 用 fontkit 讀返
        Unicode→GID，反轉就得 GID→Unicode（CIDToGIDMap 係 Identity
        嘅話 CID 就係 GID）。                                        */
let _gb1Map = null;
function gb1CidToUnicode() {
  if (_gb1Map) return _gb1Map;
  const raw = root.S2T_CID_GB1;
  if (!raw) return null;
  const m = new Map();
  for (const seg of raw.split(";")) {
    const p = seg.split(",");
    if (p.length !== 3) continue;
    const cid = parseInt(p[0], 16), uni = parseInt(p[1], 16), n = parseInt(p[2], 16);
    for (let k = 0; k < n; k++) m.set(cid + k, uni + k);
  }
  _gb1Map = m;
  return m;
}

function buildFallbackToUnicode(P, ctx, dict, info) {
  // ① Adobe-GB1
  if (info.ordering === "GB1") {
    const g = gb1CidToUnicode();
    if (g) {
      const m = new Map();
      for (const [cid, uni] of g) m.set(cid, String.fromCharCode(uni));
      info.toUniSource = "Adobe-GB1 CID 表";
      return m;
    }
    info.needGB1 = true;
  }
  // ② 由嵌入嘅字型程式自己個 cmap 反查
  if (!root.fontkit) return null;
  try {
    const desc = look(P, dict, "FontDescriptor", P.PDFDict) ||
      (() => {
        const d = look(P, dict, "DescendantFonts", P.PDFArray);
        if (!d || !d.size()) return null;
        const d0 = ctx.lookup(d.get(0), P.PDFDict);
        return d0 ? look(P, d0, "FontDescriptor", P.PDFDict) : null;
      })();
    if (!desc) return null;
    let fileRef = desc.get(P.PDFName.of("FontFile2")) || desc.get(P.PDFName.of("FontFile3"));
    if (!fileRef) return null;
    const st = ctx.lookup(fileRef);
    const bytes = st instanceof P.PDFRawStream ? P.decodePDFRawStream(st).decode() : null;
    if (!bytes) return null;
    const f = root.fontkit.create(bytes.slice(0));
    if (!f || !f.characterSet) return null;
    const m = new Map();
    for (const cp of f.characterSet) {
      try {
        const g = f.glyphForCodePoint(cp);
        if (g && g.id && !m.has(g.id)) m.set(g.id, String.fromCodePoint(cp));
      } catch (e) { /* skip */ }
    }
    if (m.size) { info.toUniSource = "字型自帶 cmap"; return m; }
  } catch (e) { /* 解唔到就算 */ }
  return null;
}

/* ---------- 3. 讀 PDF 字型 ---------- */
async function readFontInfo(P, ctx, ref) {
  const dict = ctx.lookup(ref, P.PDFDict);
  if (!dict) return null;
  const nameOf = o => (o && o.asString ? o.asString().replace(/^\//, "") : "");
  const info = {
    baseFont: nameOf(look(P, dict, "BaseFont")) || "(unknown)",
    subtype: nameOf(look(P, dict, "Subtype")),
    codeBytes: 1, codeRanges: [], toUni: new Map(), widths: new Map(), dw: 0, missingWidth: 0, hasToUnicode: false,
  };
  info.family = familyOf(info.baseFont);

  if (info.subtype === "Type0") {
    info.codeBytes = 2;
    info.dw = 1000;
    info.encoding = nameOf(look(P, dict, "Encoding"));
    const desc = look(P, dict, "DescendantFonts", P.PDFArray);
    if (desc && desc.size() > 0) {
      const d0 = ctx.lookup(desc.get(0), P.PDFDict);
      if (d0) {
        const csi = look(P, d0, "CIDSystemInfo", P.PDFDict);
        if (csi) {
          const ord = look(P, csi, "Ordering");
          if (ord && ord.asString) info.ordering = ord.asString().replace(/^\(|\)$/g, "");
          else if (ord && ord.decodeText) info.ordering = ord.decodeText();
        }
        const dw = look(P, d0, "DW");
        if (dw && dw.asNumber) info.dw = dw.asNumber();
        const W = look(P, d0, "W", P.PDFArray);
        if (W) {
          let i = 0;
          while (i < W.size()) {
            const a = ctx.lookup(W.get(i));
            const b = ctx.lookup(W.get(i + 1));
            if (!a || !b) break;
            if (b instanceof P.PDFArray) {
              const start = a.asNumber();
              for (let k = 0; k < b.size(); k++) {
                const w = ctx.lookup(b.get(k));
                if (w && w.asNumber) info.widths.set(start + k, w.asNumber());
              }
              i += 2;
            } else if (b.asNumber) {
              const c1 = a.asNumber(), c2 = b.asNumber();
              const w = ctx.lookup(W.get(i + 2));
              const wv = w && w.asNumber ? w.asNumber() : info.dw;
              for (let c = c1; c <= c2 && c - c1 < 65536; c++) info.widths.set(c, wv);
              i += 3;
            } else break;
          }
        }
      }
    }
  } else {
    const fc = look(P, dict, "FirstChar");
    const widths = look(P, dict, "Widths", P.PDFArray);
    if (fc && widths && fc.asNumber) {
      const first = fc.asNumber();
      for (let k = 0; k < widths.size(); k++) {
        const w = ctx.lookup(widths.get(k));
        if (w && w.asNumber) info.widths.set(first + k, w.asNumber());
      }
    }
    const fdesc = look(P, dict, "FontDescriptor", P.PDFDict);
    if (fdesc) {
      const mw = look(P, fdesc, "MissingWidth");
      if (mw && mw.asNumber) info.missingWidth = mw.asNumber();
    }
  }

  const tu = dict.get(P.PDFName.of("ToUnicode"));
  if (tu) {
    try {
      const st = ctx.lookup(tu);
      let bytes = null;
      if (st instanceof P.PDFRawStream) bytes = P.decodePDFRawStream(st).decode();
      else if (st && st.getContents) bytes = st.getContents();
      if (bytes) {
        const parsed = parseToUnicode(bytesToLatin1(bytes, 0, bytes.length));
        info.toUni = parsed.map;
        info.codeRanges = parsed.codeRanges || [];
        if (info.subtype === "Type0") info.codeBytes = parsed.codeBytes || 2;
        info.hasToUnicode = info.toUni.size > 0;
      }
    } catch (e) { /* 解唔到就當冇 */ }
  }
  if (!info.hasToUnicode) {
    const fb = buildFallbackToUnicode(P, ctx, dict, info);
    if (fb && fb.size) { info.toUni = fb; info.hasToUnicode = true; info.fallback = true; }
  }
  info.widthOf = code => (info.widths.has(code) ? info.widths.get(code) : info.dw);
  return info;
}

/* ---------- 4. 簡→繁（長度守恆） ---------- */
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const PUNCT_RE = /[\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE4F\uFF00-\uFFEF]/;
const isCJK = ch => CJK_RE.test(ch);
const isCJKPunct = ch => PUNCT_RE.test(ch);

/**
 * @param {string[]} chars   原文漢字（逐個）
 * @param {Object}   dict    S2T_DICT
 * @param {Map}      overrides 人手指定（簡→繁）
 * @param {string}   variant "hk" | "tw" | "raw"
 *   OpenCC 原始 s2t 表用嘅係舊異體字（例如 为→爲、里→裏），
 *   所以要再過一層港／台標準字形表。變體修正只會套用喺
 *   「已經轉換咗」嘅字，原本就係繁體嘅字一律唔郁。
 */
function convertSequence(chars, dict, overrides, variant, phrases) {
  const s = chars.join("");
  const out = new Array(chars.length);
  const fixed = new Array(chars.length).fill(false);   // 用家指定嘅，唔再套變體修正
  const PH = dict.p, CH = dict.c, maxp = dict.maxp || 8;
  const VM = (variant && dict[variant]) || null;
  const CUS = phrases instanceof Map ? phrases : null;
  let cusMax = 0;
  if (CUS) for (const k of CUS.keys()) cusMax = Math.max(cusMax, k.length);

  let i = 0;
  while (i < s.length) {
    // ① 自訂詞組（最高優先，長嘅先試）
    let hit = false;
    if (CUS && cusMax > 1) {
      for (let L = Math.min(cusMax, s.length - i); L >= 2; L--) {
        const t = CUS.get(s.substr(i, L));
        if (t && t.length === L) {
          for (let k = 0; k < L; k++) { out[i + k] = t[k]; fixed[i + k] = true; }
          i += L; hit = true; break;
        }
      }
    }
    if (hit) continue;

    // ② 自訂單字
    if (overrides && overrides.has(s[i])) { out[i] = overrides.get(s[i]); fixed[i] = true; i++; continue; }

    // ③ 內建詞組表（OpenCC STPhrases）
    for (let L = Math.min(maxp, s.length - i); L >= 2; L--) {
      const t = PH[s.substr(i, L)];
      if (t && t.length === L) {
        let blocked = false;
        for (let k = 0; k < L; k++) {
          if (overrides && overrides.has(s[i + k])) blocked = true;
          if (CUS && cusMax > 1) for (let L2 = 2; L2 <= Math.min(cusMax, s.length - i - k); L2++) {
            if (CUS.has(s.substr(i + k, L2))) blocked = true;
          }
        }
        if (!blocked) {
          for (let k = 0; k < L; k++) out[i + k] = t[k];
          i += L; hit = true; break;
        }
      }
    }
    if (hit) continue;

    // ④ 內建單字表（OpenCC STCharacters）
    const one = CH[s[i]];
    out[i] = one && one.length === 1 ? one : s[i];
    i++;
  }

  // ⑤ 港／台標準字形修正：只套喺「有改動、而且唔係用家指定」嘅字
  if (VM) {
    for (let k = 0; k < out.length; k++) {
      if (!fixed[k] && out[k] !== s[k] && VM[out[k]]) out[k] = VM[out[k]];
    }
  }
  return out;
}

/* ---------- 5. 掃描一條 content stream ---------- */
function scanStream(u8, fontInfos) {
  const toks = tokenize(u8);
  const shows = [];
  const units = [];
  let curFontKey = null, curFontSize = null;
  const stack = [];
  let operands = [];
  const missingToUni = new Set();
  const samples = new Map();          // family -> { x, y, size, n }
  let tmX = 0, tmY = 0, tmA = 1, lastWasTm = false;

  for (let ti = 0; ti < toks.length; ti++) {
    const tk = toks[ti];
    if (tk.t !== "op") { operands.push(tk); continue; }
    const op = tk.v;

    if (op === "Tm") {
      const n = operands.filter(o => o.t === "num");
      if (n.length >= 6) { tmA = n[0].v; tmX = n[4].v; tmY = n[5].v; lastWasTm = true; }
      operands = [];
      continue;
    }
    if (op === "Tf") {
      const nm = [...operands].reverse().find(o => o.t === "name");
      const sz = [...operands].reverse().find(o => o.t === "num");
      if (nm) curFontKey = nm.v;
      if (sz) curFontSize = sz.v;
      operands = [];
      continue;
    }
    if (op === "q") { stack.push([curFontKey, curFontSize]); operands = []; continue; }
    if (op === "Q") { const s = stack.pop(); if (s) { curFontKey = s[0]; curFontSize = s[1]; } operands = []; continue; }

    if (op === "Tj" || op === "TJ" || op === "'" || op === '"') {
      const fi = curFontKey ? fontInfos.get(curFontKey) : null;
      if (fi && fi.hasToUnicode && operands.length && curFontSize != null) {
        const rec = {
          start: operands[0].s, end: tk.e, op, fontKey: curFontKey,
          fontSize: curFontSize, fi, items: [], pre: "",
        };
        // ' 同 " 有額外副作用，要喺取代文字入面重現返
        if (op === "'") rec.pre = "T* ";
        if (op === '"') {
          const nums = operands.filter(o => o.t === "num");
          const aw = nums[0] ? fmtNum(nums[0].v) : "0";
          const ac = nums[1] ? fmtNum(nums[1].v) : "0";
          rec.pre = aw + " Tw " + ac + " Tc T* ";
        }
        for (const o of operands) {
          if (o.t === "str" || o.t === "hex") {
            const cb = fi.codeBytes;
            for (let i = 0; i + cb <= o.v.length; i += cb) {
              let code = 0;
              for (let k = 0; k < cb; k++) code = (code << 8) | o.v[i + k];
              const u = fi.toUni.get(code);
              const ch = u && u.length === 1 ? u : null;
              const item = { kind: "glyph", code, cb, ch, to: null };
              rec.items.push(item);
              if (ch && isCJK(ch)) units.push({ rec, item, ch, han: true });
              else if (ch && isCJKPunct(ch)) units.push({ rec, item, ch, han: false });
            }
          } else if (o.t === "num" && op === "TJ") {
            rec.items.push({ kind: "num", v: o.v });
          }
        }
        if (rec.items.length) {
          shows.push(rec);
          // 記低一個有代表性嘅樣本位置，畀 UI 喺報告度顯示原本字體嘅樣
          const hanN = rec.items.filter(it => it.kind === "glyph" && it.ch && isCJK(it.ch)).length;
          if (lastWasTm && hanN >= 2) {
            const eff = Math.abs(tmA) * curFontSize;
            const prev = samples.get(fi.family);
            const score = eff * Math.min(hanN, 6);
            if (!prev || score > prev.score) {
              samples.set(fi.family, { x: tmX, y: tmY, size: eff, n: hanN, score });
            }
          }
        }
      } else if (fi && !fi.hasToUnicode) {
        missingToUni.add(fi.baseFont);
      }
      operands = [];
      lastWasTm = false;
      continue;
    }
    operands = [];
    if (op !== "Tm") lastWasTm = false;
  }
  return { units, shows, missingToUni, samples };
}

/* ---------- 6. 產生取代文字 ---------- */
function hexOfCode(code, cb) {
  let h = "";
  for (let k = cb - 1; k >= 0; k--) h += ((code >> (8 * k)) & 0xff).toString(16).toUpperCase().padStart(2, "0");
  return h;
}

function buildReplacement(rec) {
  // 將 items 分段：連續「原字型」／「新字型」為一段
  const runs = [];
  let cur = null;
  for (const it of rec.items) {
    if (it.kind === "num") {
      if (!cur) { cur = { mode: "old", res: null, items: [] }; runs.push(cur); }
      cur.items.push(it);
      continue;
    }
    const mode = it.to ? "new" : "old";
    const res = it.to ? it.to.res : null;
    if (!cur || cur.mode !== mode || cur.res !== res) {
      cur = { mode, res, items: [] };
      runs.push(cur);
    }
    cur.items.push(it);
  }

  const size = fmtNum(rec.fontSize);
  let out = rec.pre;
  let curRes = null;   // null = 原字型
  for (const run of runs) {
    const want = run.mode === "new" ? run.res : null;
    if (want !== curRes) {
      out += "/" + (want || rec.fontKey) + " " + size + " Tf ";
      curRes = want;
    }
    let arr = "[";
    for (const it of run.items) {
      if (it.kind === "num") { arr += " " + fmtNum(it.v) + " "; continue; }
      if (it.to) {
        arr += "<" + it.to.hex + ">";
        if (Math.abs(it.to.adjust) >= 0.5) arr += " " + fmtNum(Math.round(it.to.adjust * 10) / 10) + " ";
      } else {
        arr += "<" + hexOfCode(it.code, it.cb) + ">";
      }
    }
    arr += "]TJ ";
    out += arr;
  }
  if (curRes !== null) out += "/" + rec.fontKey + " " + size + " Tf";
  return out;
}

/* ---------- 7. Resources / Form XObject ---------- */
function getResources(P, ctx, node) {
  let n = node;
  for (let i = 0; i < 32 && n; i++) {
    const r = look(P, n, "Resources", P.PDFDict);
    if (r) return r;
    n = look(P, n, "Parent", P.PDFDict);
  }
  return null;
}

function collectFormXObjects(P, ctx, res, seen, out, depth) {
  if (!res || depth > 5) return;
  const xo = look(P, res, "XObject", P.PDFDict);
  if (!xo) return;
  for (const [, val] of xo.entries()) {
    const tag = val && val.toString ? val.toString() : "";
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    let st = null;
    try { st = ctx.lookup(val); } catch (e) { continue; }
    if (!st || !st.dict) continue;
    const sub = look(P, st.dict, "Subtype");
    if (!sub || !sub.asString || sub.asString() !== "/Form") continue;
    const inner = look(P, st.dict, "Resources", P.PDFDict);
    out.push({ kind: "form", stream: st, ref: val, res: inner });
    collectFormXObjects(P, ctx, inner, seen, out, depth + 1);
  }
}

/* ---------- 8. fontkit 子集化修正 ----------
   fontkit 嘅 short-format `loca` 表係「offset ÷ 2」咁存，
   所以每個 glyph 資料嘅長度必須係雙數；但 fontkit 冇為單數長度嘅
   glyph 補位 → 之後全部 offset 錯晒，大部分字變空白。
   （子集大過 64KB 會自動轉 long format，所以有時又「啱」，好誤導。）
   呢度喺 prototype 補返一個 byte 就解決。                              */
let _fkPatched = false;
function patchFontkitSubset(fontkitLib, fontBytes) {
  if (_fkPatched) return true;
  try {
    const f = fontkitLib.create(fontBytes.slice(0));
    if (!f || typeof f.createSubset !== "function") return false;
    const subset = f.createSubset();
    const proto = Object.getPrototypeOf(subset);
    if (!proto || typeof proto._addGlyph !== "function") return false;
    if (proto.__s2tPatched) { _fkPatched = true; return true; }
    const orig = proto._addGlyph;
    proto._addGlyph = function (gid) {
      const r = orig.call(this, gid);
      const arr = this.glyf;
      const last = arr[arr.length - 1];
      if (last && (last.length & 1)) {
        const C = last.constructor;
        let padded;
        if (C && typeof C.concat === "function" && typeof C.alloc === "function") {
          padded = C.concat([last, C.alloc(1)]);
        } else if (C && typeof C.alloc === "function") {
          padded = C.alloc(last.length + 1); padded.set(last);
        } else {
          padded = new Uint8Array(last.length + 1); padded.set(last);
        }
        arr[arr.length - 1] = padded;
        this.offset += 1;
      }
      return r;
    };
    proto.__s2tPatched = true;
    _fkPatched = true;
    return true;
  } catch (e) {
    console.warn("[S2T] fontkit subset patch 失敗", e);
    return false;
  }
}

function fontFlavour(bytes) {
  if (!bytes || bytes.length < 4) return "unknown";
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (tag === "OTTO") return "otf";            // CFF outline
  if (tag === "ttcf") return "ttc";
  if (tag === "true" || tag === "\x00\x01\x00\x00") return "ttf";
  return "unknown";
}

/* ---------- 9. 主函式 ---------- */
/**
 * @param {ArrayBuffer} arrayBuffer 原 PDF
 * @param {Object} opts
 *   fonts        : [{ id, name, bytes }]   繁體替換字型
 *   fontAssign   : { [family]: fontId }    每隻原字型用邊隻替換字型
 *   defaultFontId: string
 *   overrides    : Map<簡,繁>              人手指定
 *   variant      : "hk"|"tw"|"raw"        標準字形（預設 hk）
 *   phrases      : Map<簡詞,繁詞>          自訂詞組優先表（最高優先）
 *   redraw       : "changed"|"all"        "all" = 連唔使改嘅漢字都用新字型重繪
 *   redrawPunct  : bool                   統一字型時連全形標點都重繪
 *   subset       : bool                    子集化（TTF 建議 true）
 *   dryRun       : bool                    只分析唔改嘢
 *   onProgress   : (msg, pct) => {}
 */
async function convert(arrayBuffer, opts) {
  opts = opts || {};
  const P = root.PDFLib;
  const D = root.S2T_DICT;
  if (!P) throw new Error("未載入 pdf-lib");
  if (!D) throw new Error("未載入 lib/s2t-dict.js（簡繁對照表）");
  const onProgress = opts.onProgress || (() => {});
  const dryRun = !!opts.dryRun;
  const variant = opts.variant || "hk";   // hk / tw / raw
  const redrawAll = opts.redraw === "all";     // 統一字型：連唔使改嘅漢字都重繪
  const redrawPunct = redrawAll && !!opts.redrawPunct;

  const doc = await P.PDFDocument.load(arrayBuffer, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;

  const embedded = new Map();
  let subsetUsed = false;
  if (!dryRun) {
    if (!opts.fonts || !opts.fonts.length) throw new Error("未提供繁體字型");
    if (!root.fontkit) throw new Error("fontkit 未載入");
    doc.registerFontkit(root.fontkit);
    for (const f of opts.fonts) {
      const flav = fontFlavour(f.bytes);
      // CFF/OTF 嘅子集化 fontkit 一樣有 bug，而且修唔到 → 強制完整嵌入
      let useSubset = opts.subset !== false && flav === "ttf";
      if (useSubset) useSubset = patchFontkitSubset(root.fontkit, f.bytes);
      if (useSubset) subsetUsed = true;
      const pf = await doc.embedFont(f.bytes.slice(0), { subset: useSubset });
      let fk = null;
      try { fk = pf.embedder && pf.embedder.font ? pf.embedder.font : null; } catch (e) {}
      embedded.set(f.id, {
        id: f.id, name: f.name, pdfFont: pf, fk,
        resName: "S2Tf" + String(f.id).replace(/[^A-Za-z0-9]/g, ""),
        flavour: flav, subset: useSubset,
      });
    }
  }

  const stats = {
    totalCJK: 0, changed: 0, redrawn: 0, pagesTouched: 0, recovered: new Map(), needGB1: false,
    samples: new Map(),
    noGlyph: new Map(), missingToUni: new Set(),
    pairs: new Map(), families: new Map(), neededChars: new Set(),
    subsetUsed,
  };

  const pickFont = family => {
    if (!embedded.size) return null;
    const id = (opts.fontAssign && opts.fontAssign[family]) || opts.defaultFontId;
    return embedded.get(id) || embedded.values().next().value;
  };

  const hasGlyph = (target, ch) => {
    if (!target || !target.fk || !target.fk.hasGlyphForCodePoint) return true;
    try { return !!target.fk.hasGlyphForCodePoint(ch.codePointAt(0)); } catch (e) { return true; }
  };

  const pages = doc.getPages();
  for (let pi = 0; pi < pages.length; pi++) {
    onProgress(`${dryRun ? "分析" : "轉換"}第 ${pi + 1} / ${pages.length} 頁…`, pi / pages.length * 0.9);
    const page = pages[pi];
    const pageRes = getResources(P, ctx, page.node);
    const targets = [{ kind: "page", page, res: pageRes }];
    collectFormXObjects(P, ctx, pageRes, new Set(), targets, 0);

    for (const tgt of targets) {
      let bytes = null;
      try {
        if (tgt.kind === "form") {
          bytes = P.decodePDFRawStream(tgt.stream).decode();
        } else {
          const contents = page.node.Contents();
          if (!contents) continue;
          if (contents instanceof P.PDFArray) {
            const chunks = [];
            let total = 0;
            for (let k = 0; k < contents.size(); k++) {
              const st = ctx.lookup(contents.get(k));
              if (!st) continue;
              const b = st instanceof P.PDFRawStream ? P.decodePDFRawStream(st).decode() : st.getContents();
              chunks.push(b); total += b.length + 1;
            }
            bytes = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { bytes.set(c, off); off += c.length; bytes[off++] = 0x0a; }
          } else {
            const st = ctx.lookup(contents);
            if (!st) continue;
            bytes = st instanceof P.PDFRawStream ? P.decodePDFRawStream(st).decode() : st.getContents();
          }
        }
      } catch (e) { continue; }
      if (!bytes || !bytes.length || !tgt.res) continue;

      const fontsDict = look(P, tgt.res, "Font", P.PDFDict);
      if (!fontsDict) continue;
      const fontInfos = new Map();
      for (const [key, val] of fontsDict.entries()) {
        const nm = key.asString().replace(/^\//, "");
        const fi = await readFontInfo(P, ctx, val);
        if (fi) fontInfos.set(nm, fi);
      }
      if (!fontInfos.size) continue;

      for (const [, fi] of fontInfos) {
        if (fi.fallback) stats.recovered.set(fi.family, fi.toUniSource || "fallback");
        if (fi.needGB1) stats.needGB1 = true;
      }
      const { units, missingToUni, samples } = scanStream(bytes, fontInfos);
      missingToUni.forEach(x => stats.missingToUni.add(familyOf(x)));
      if (tgt.kind === "page") {
        for (const [fam, sm] of samples) {
          const prev = stats.samples.get(fam);
          if (!prev || sm.score > prev.score) stats.samples.set(fam, Object.assign({ page: pi }, sm));
        }
      }
      if (!units.length) continue;
      stats.totalCJK += units.filter(u => u.han).length;

      // 只有漢字先參與簡繁轉換；標點淨係喺「統一字型」模式先會重繪
      const hanUnits = units.filter(u => u.han);
      const src = hanUnits.map(u => u.ch);
      const dst = convertSequence(src, D, opts.overrides, variant, opts.phrases);
      const target4 = new Map();
      hanUnits.forEach((u, k) => target4.set(u, dst[k]));

      let touched = 0;
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        const srcCh = u.ch;
        const dstCh = u.han ? target4.get(u) : srcCh;
        const isChange = dstCh !== srcCh;
        if (!isChange) {
          if (!redrawAll) continue;                       // 只轉換模式：唔使改就唔郁
          if (!u.han && !redrawPunct) continue;           // 標點要另外開先重繪
          if (dryRun) { stats.redrawn++; stats.neededChars.add(srcCh); continue; }
        }
        const fam = u.rec.fi.family;
        if (isChange) {
          const fe = stats.families.get(fam) || { changed: 0, total: 0 };
          fe.changed++; stats.families.set(fam, fe);
          stats.pairs.set(srcCh + "→" + dstCh, (stats.pairs.get(srcCh + "→" + dstCh) || 0) + 1);
        }
        stats.neededChars.add(dstCh);

        if (dryRun) { stats.changed++; continue; }

        const target = pickFont(fam);
        if (!target) continue;

        // 字形 fallback：目標字冇字形就試下其他繁體候選（例如 爲 → 為）
        let ch = dstCh;
        if (!hasGlyph(target, ch)) {
          const vm = D[variant] || {};
          const cands = [];
          for (const a of (D.alt && D.alt[srcCh]) || []) { cands.push(a); if (vm[a]) cands.push(vm[a]); }
          if (D.c[srcCh]) cands.push(D.c[srcCh]);
          cands.push(srcCh);   // 最後手段：保留原字，好過變空白
          const found = cands.find(a => a.length === 1 && a !== ch && hasGlyph(target, a));
          if (found) ch = found;
          else {
            if (isChange) stats.noGlyph.set(dstCh, (stats.noGlyph.get(dstCh) || 0) + 1);
            continue;   // 冇字形就保持原樣，唔會變空白
          }
        }

        let hex;
        try { hex = target.pdfFont.encodeText(ch).toString().replace(/[<>]/g, ""); }
        catch (e) { stats.noGlyph.set(ch, (stats.noGlyph.get(ch) || 0) + 1); continue; }

        const origW = u.rec.fi.widthOf(u.item.code);
        let newW = origW;
        try { newW = target.pdfFont.widthOfTextAtSize(ch, 1000); } catch (e) {}
        u.item.to = { ch, hex, adjust: newW - origW, res: target.resName };
        u.rec._dirty = true;
        touched++;
        if (isChange) stats.changed++; else stats.redrawn++;
      }

      // 統計每隻原字型嘅漢字總數（畀 UI 顯示）
      for (const u of hanUnits) {
        const fam = u.rec.fi.family;
        const fe = stats.families.get(fam) || { changed: 0, total: 0 };
        fe.total++; stats.families.set(fam, fe);
      }

      if (dryRun || !touched) continue;

      // 產生 edits（只改動 show operator 嗰段 bytes）
      const edits = [];
      const done = new Set();
      for (const u of units) {
        if (!u.rec._dirty || done.has(u.rec)) continue;
        done.add(u.rec);
        edits.push({ start: u.rec.start, end: u.rec.end, text: buildReplacement(u.rec) });
      }
      edits.sort((a, b) => a.start - b.start);

      let outStr = "", cursor = 0;
      for (const ed of edits) {
        if (ed.start < cursor) continue;
        outStr += bytesToLatin1(bytes, cursor, ed.start);
        outStr += ed.text;
        cursor = ed.end;
      }
      outStr += bytesToLatin1(bytes, cursor, bytes.length);
      const newBytes = latin1ToBytes(outStr);

      const newStream = ctx.flateStream(newBytes);
      if (tgt.kind === "form") {
        for (const [k, v] of tgt.stream.dict.entries()) {
          const kn = k.asString();
          if (kn === "/Length" || kn === "/Filter" || kn === "/DecodeParms") continue;
          newStream.dict.set(k, v);
        }
        ctx.assign(tgt.ref, newStream);
      } else {
        page.node.set(P.PDFName.of("Contents"), ctx.register(newStream));
      }

      // 將替換字型加入呢個 resources
      let fdict = look(P, tgt.res, "Font", P.PDFDict);
      if (!fdict) { fdict = ctx.obj({}); tgt.res.set(P.PDFName.of("Font"), fdict); }
      for (const [, ent] of embedded) {
        const key = P.PDFName.of(ent.resName);
        if (!fdict.get(key)) fdict.set(key, ent.pdfFont.ref);
      }
      stats.pagesTouched++;
    }
  }

  if (dryRun) return { bytes: null, stats };
  onProgress("儲存中…", 0.95);
  const outBytes = await doc.save({ useObjectStreams: false });
  return { bytes: outBytes, stats };
}

/* ---------- 10. 真正底層刪除文字（改寫 content stream） ----------
   原理：
     1. 追蹤完整 PDF 座標變換（CTM、q/Q、cm、BT/ET、Tm、Td、TD、T*、
        Tf、Tc、Tw、Tz、TL、Tr、Ts、Form XObject /Matrix 與 Do）。
     2. 算出每個 glyph 在 PDF 頁面用戶空間嘅中心點與邊界框。
     3. 將命中刪除區域（rects）嘅 glyph 由 Tj/TJ/'/" 中真正移除，
        並以負數 TJ 偏移量補償字寬，令同一行後面未刪嘅字完全唔走位。
     4. 偵測無法真刪除嘅目標（掃描件／純圖片／向量輪廓字／隱形 OCR
        文字層 Tr=3／未能對上字數嘅特殊字型），自動回報 fallbackIds，
        交由上層以抽底色遮蓋或高 DPI 轉圖徹底銷毀處理。
   --------------------------------------------------------------------- */
const STD_HELV_WIDTHS = {
  32:278,33:278,34:355,35:556,36:556,37:889,38:667,39:191,40:333,41:333,
  42:389,43:584,44:278,45:333,46:278,47:278,48:556,49:556,50:556,51:556,
  52:556,53:556,54:556,55:556,56:556,57:556,58:278,59:278,60:584,61:584,
  62:584,63:556,64:1015,65:667,66:667,67:722,68:722,69:667,70:611,71:778,
  72:722,73:278,74:500,75:667,76:556,77:833,78:722,79:778,80:667,81:778,
  82:722,83:667,84:611,85:722,86:667,87:944,88:667,89:667,90:611,91:278,
  92:278,93:278,94:469,95:556,96:333,97:556,98:556,99:500,100:556,101:556,
  102:278,103:556,104:556,105:222,106:222,107:500,108:222,109:833,110:556,
  111:556,112:556,113:556,114:333,115:500,116:278,117:556,118:500,119:722,
  120:500,121:500,122:500,123:334,124:260,125:334,126:584
};

function matMul(m1, m2) {
  return [
    m2[0] * m1[0] + m2[2] * m1[1],
    m2[1] * m1[0] + m2[3] * m1[1],
    m2[0] * m1[2] + m2[2] * m1[3],
    m2[1] * m1[2] + m2[3] * m1[3],
    m2[0] * m1[4] + m2[2] * m1[5] + m2[4],
    m2[1] * m1[4] + m2[3] * m1[5] + m2[5],
  ];
}

function matApply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function getEffectiveWidth(fi, code, cb) {
  if (fi.widths.has(code)) return fi.widths.get(code);
  if (fi.subtype === "Type0") {
    if (fi.dw) return fi.dw;
    return cb >= 2 ? 1000 : 500;
  }
  if (fi.missingWidth > 0) return fi.missingWidth;
  if (/Courier/i.test(fi.baseFont || "")) return 600;
  if (STD_HELV_WIDTHS[code] !== undefined) return STD_HELV_WIDTHS[code];
  return 556;
}

function decodeGlyphStream(bytes, fi) {
  const out = [];
  if (!bytes || !bytes.length) return out;
  const ranges = fi.codeRanges || [];
  const has1 = ranges.some(r => r.bytes === 1);
  const has2 = ranges.some(r => r.bytes === 2);
  const variable = fi.subtype === "Type0" && has1 && has2 &&
    !/Identity|UCS2|UTF16/i.test(fi.encoding || "");

  if (variable) {
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i];
      const match1 = ranges.some(r => r.bytes === 1 && b0 >= r.lo && b0 <= r.hi);
      if (match1 || i + 1 >= bytes.length) {
        out.push({ code: b0, cb: 1 });
        i += 1;
      } else {
        out.push({ code: (b0 << 8) | bytes[i + 1], cb: 2 });
        i += 2;
      }
    }
    return out;
  }
  const cb = fi.codeBytes || (fi.subtype === "Type0" ? 2 : 1);
  for (let i = 0; i + cb <= bytes.length; i += cb) {
    let code = 0;
    for (let k = 0; k < cb; k++) code = (code << 8) | bytes[i + k];
    out.push({ code, cb });
  }
  return out;
}

function scanStreamForDelete(u8, fontInfos, baseCtm) {
  const toks = tokenize(u8);
  const shows = [];
  const formCalls = new Map(); // xobjName -> CTM[]

  let ctm = (baseCtm || [1, 0, 0, 1, 0, 0]).slice();
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  let curFontKey = null, curFontSize = 0;
  let tc = 0, tw = 0, th = 1, tl = 0, tr = 0, ts = 0;
  const stack = [];
  let operands = [];

  for (let ti = 0; ti < toks.length; ti++) {
    const tk = toks[ti];
    if (tk.t !== "op") { operands.push(tk); continue; }
    const op = tk.v;

    if (op === "q") {
      stack.push({ ctm: ctm.slice(), curFontKey, curFontSize, tc, tw, th, tl, tr, ts });
      operands = [];
      continue;
    }
    if (op === "Q") {
      const s = stack.pop();
      if (s) {
        ctm = s.ctm; curFontKey = s.curFontKey; curFontSize = s.curFontSize;
        tc = s.tc; tw = s.tw; th = s.th; tl = s.tl; tr = s.tr; ts = s.ts;
      }
      operands = [];
      continue;
    }
    if (op === "cm") {
      const n = operands.filter(o => o.t === "num");
      if (n.length >= 6) {
        const m = [n[n.length - 6].v, n[n.length - 5].v, n[n.length - 4].v,
                   n[n.length - 3].v, n[n.length - 2].v, n[n.length - 1].v];
        ctm = matMul(m, ctm);
      }
      operands = [];
      continue;
    }
    if (op === "Do") {
      const nm = [...operands].reverse().find(o => o.t === "name");
      if (nm) {
        if (!formCalls.has(nm.v)) formCalls.set(nm.v, []);
        formCalls.get(nm.v).push(ctm.slice());
      }
      operands = [];
      continue;
    }
    if (op === "BT") {
      tm = [1, 0, 0, 1, 0, 0];
      tlm = [1, 0, 0, 1, 0, 0];
      operands = [];
      continue;
    }
    if (op === "ET") { operands = []; continue; }
    if (op === "Tm") {
      const n = operands.filter(o => o.t === "num");
      if (n.length >= 6) {
        tm = [n[n.length - 6].v, n[n.length - 5].v, n[n.length - 4].v,
              n[n.length - 3].v, n[n.length - 2].v, n[n.length - 1].v];
        tlm = tm.slice();
      }
      operands = [];
      continue;
    }
    if (op === "Td" || op === "TD") {
      const n = operands.filter(o => o.t === "num");
      if (n.length >= 2) {
        const tx = n[n.length - 2].v, ty = n[n.length - 1].v;
        if (op === "TD") tl = -ty;
        tlm = matMul([1, 0, 0, 1, tx, ty], tlm);
        tm = tlm.slice();
      }
      operands = [];
      continue;
    }
    if (op === "T*") {
      tlm = matMul([1, 0, 0, 1, 0, -tl], tlm);
      tm = tlm.slice();
      operands = [];
      continue;
    }
    if (op === "Tf") {
      const nm = [...operands].reverse().find(o => o.t === "name");
      const sz = [...operands].reverse().find(o => o.t === "num");
      if (nm) curFontKey = nm.v;
      if (sz) curFontSize = sz.v;
      operands = [];
      continue;
    }
    if (op === "Tc") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) tc = n.v; operands = []; continue; }
    if (op === "Tw") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) tw = n.v; operands = []; continue; }
    if (op === "Tz") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) th = n.v / 100; operands = []; continue; }
    if (op === "TL") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) tl = n.v; operands = []; continue; }
    if (op === "Tr") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) tr = Math.round(n.v); operands = []; continue; }
    if (op === "Ts") { const n = [...operands].reverse().find(o => o.t === "num"); if (n) ts = n.v; operands = []; continue; }

    if (op === "Tj" || op === "TJ" || op === "'" || op === '"') {
      let pre = "";
      if (op === "'") {
        tlm = matMul([1, 0, 0, 1, 0, -tl], tlm);
        tm = tlm.slice();
        pre = "T* ";
      } else if (op === '"') {
        const nums = operands.filter(o => o.t === "num");
        const aw = nums[0] ? nums[0].v : 0;
        const ac = nums[1] ? nums[1].v : 0;
        tw = aw; tc = ac;
        tlm = matMul([1, 0, 0, 1, 0, -tl], tlm);
        tm = tlm.slice();
        pre = fmtNum(aw) + " Tw " + fmtNum(ac) + " Tc T* ";
      }

      const fi = curFontKey ? fontInfos.get(curFontKey) : null;
      if (fi && operands.length) {
        const rec = {
          start: operands[0].s, end: tk.e, op, fontKey: curFontKey,
          fontSize: curFontSize, fi, items: [], pre, _dirty: false,
        };
        const effFs = curFontSize || 1;
        for (const o of operands) {
          if (o.t === "str" || o.t === "hex") {
            const glyphs = decodeGlyphStream(o.v, fi);
            for (const g of glyphs) {
              const w0 = getEffectiveWidth(fi, g.code, g.cb);
              const isSpace = (g.cb === 1 && g.code === 0x20);
              const trm = matMul([curFontSize * th, 0, 0, curFontSize, 0, ts], matMul(tm, ctm));
              const p0 = matApply(trm, 0, 0);
              const p1 = matApply(trm, w0 / 1000, 0);
              const pTop = matApply(trm, 0, 0.85);
              const pBot = matApply(trm, w0 / 1000, -0.15);
              const cen = matApply(trm, (w0 / 1000) * 0.5, 0.35);
              const gx1 = Math.min(p0[0], p1[0], pTop[0], pBot[0]);
              const gx2 = Math.max(p0[0], p1[0], pTop[0], pBot[0]);
              const gy1 = Math.min(p0[1], p1[1], pTop[1], pBot[1]);
              const gy2 = Math.max(p0[1], p1[1], pTop[1], pBot[1]);
              const adj = -(w0 + (tc / effFs) * 1000 + (isSpace ? (tw / effFs) * 1000 : 0));
              const tx = ((w0 / 1000) * curFontSize + tc + (isSpace ? tw : 0)) * th;
              tm = matMul([1, 0, 0, 1, tx, 0], tm);
              let ch = fi.toUni.get(g.code) || null;
              if (!ch && g.cb === 1 && g.code >= 32 && g.code <= 126) ch = String.fromCharCode(g.code);
              const gAngle = Math.atan2(trm[1], trm[0]);
              const gFontH = Math.hypot(trm[2], trm[3]) || Math.hypot(trm[0], trm[1]) || 1;
              rec.items.push({
                kind: "glyph", code: g.code, cb: g.cb, w0, adj, tr, ch,
                gAngle, gFontH,
                cx: cen[0], cy: cen[1], gx1, gy1, gx2, gy2, del: false,
              });
            }
          } else if (o.t === "num" && op === "TJ") {
            const tx = (-o.v / 1000) * curFontSize * th;
            tm = matMul([1, 0, 0, 1, tx, 0], tm);
            rec.items.push({ kind: "num", v: o.v });
          }
        }
        if (rec.items.length) shows.push(rec);
      }
      operands = [];
      continue;
    }
    operands = [];
  }
  return { shows, formCalls };
}

function angleDiffAbs(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

function glyphHitsRect(it, r) {
  // 若刪除框帶有文字角度（反白刪字），只刪除同方向嘅字（避免斜字浮水印誤刪背後橫排音符／內文）
  if (typeof r.angle === "number" && typeof it.gAngle === "number") {
    if (angleDiffAbs(it.gAngle, r.angle) > 0.42) return false;
  }
  // 若刪除框帶有字高資訊，避免大號浮水印誤刪細號符號，或細號字誤刪大號浮水印
  if (r.fontH > 0 && it.gFontH > 0) {
    const ratio = it.gFontH / r.fontH;
    if (ratio < 0.28 || ratio > 3.4) return false;
  }

  const rx1 = Math.min(r.x1, r.x2), rx2 = Math.max(r.x1, r.x2);
  const ry1 = Math.min(r.y1, r.y2), ry2 = Math.max(r.y1, r.y2);
  const gw = Math.max(0.5, it.gx2 - it.gx1);
  const gh = Math.max(1, it.gy2 - it.gy1);
  const rh = Math.max(1, ry2 - ry1);
  const rw = Math.max(1, rx2 - rx1);

  const ovY = Math.min(it.gy2, ry2) - Math.max(it.gy1, ry1);
  const vOk = (it.cy >= ry1 - gh * 0.25 && it.cy <= ry2 + gh * 0.25) ||
              (ovY > 0 && ovY >= Math.min(gh, rh) * 0.4);
  if (!vOk) return false;

  const ovX = Math.min(it.gx2, rx2) - Math.max(it.gx1, rx1);
  const hOk = (it.cx >= rx1 - 0.5 && it.cx <= rx2 + 0.5) ||
              (ovX > 0 && ovX >= Math.min(gw, rw) * 0.45);
  return hOk;
}

function buildDeleteReplacement(rec) {
  const parts = [];
  let hexBuf = "";
  let pendingNum = 0;

  const flushHex = () => { if (hexBuf) { parts.push("<" + hexBuf + ">"); hexBuf = ""; } };
  const flushNum = () => {
    if (Math.abs(pendingNum) >= 0.05) {
      parts.push(fmtNum(Math.round(pendingNum * 100) / 100));
      pendingNum = 0;
    }
  };

  for (const it of rec.items) {
    if (it.kind === "num") {
      flushHex();
      pendingNum += it.v;
    } else if (it.del) {
      flushHex();
      pendingNum += it.adj;
    } else {
      flushNum();
      hexBuf += hexOfCode(it.code, it.cb);
    }
  }
  flushHex();
  flushNum();
  return rec.pre + "[" + parts.join(" ") + "]TJ";
}

function readFormMatrix(P, ctx, dict) {
  const arr = look(P, dict, "Matrix", P.PDFArray);
  if (!arr || arr.size() < 6) return [1, 0, 0, 1, 0, 0];
  const m = [];
  for (let i = 0; i < 6; i++) {
    const v = ctx.lookup(arr.get(i));
    m.push(v && v.asNumber ? v.asNumber() : (i === 0 || i === 3 ? 1 : 0));
  }
  return m;
}

function collectFormXObjectsWithCtm(P, ctx, res, formCalls, seen, out, depth) {
  if (!res || depth > 5 || !formCalls || !formCalls.size) return;
  const xo = look(P, res, "XObject", P.PDFDict);
  if (!xo) return;
  for (const [key, val] of xo.entries()) {
    const name = key.asString().replace(/^\//, "");
    // 只處理本頁／本層 stream 真正透過 Do 呼叫過嘅 Form XObject，避免誤觸多頁共用 Resources 嘅其他頁模板
    if (!formCalls.has(name)) continue;
    const tag = val && val.toString ? val.toString() : "";
    if (!tag || seen.has(tag)) continue;
    let st = null;
    try { st = ctx.lookup(val); } catch (e) { continue; }
    if (!st || !st.dict) continue;
    const sub = look(P, st.dict, "Subtype");
    if (!sub || !sub.asString || sub.asString() !== "/Form") continue;
    seen.add(tag);
    const inner = look(P, st.dict, "Resources", P.PDFDict) || res;
    const fMat = readFormMatrix(P, ctx, st.dict);
    const calls = formCalls.get(name);
    const baseCtm = matMul(fMat, calls[0]);
    out.push({ kind: "form", stream: st, ref: val, res: inner, baseCtm });
  }
}

/**
 * 真正由 PDF content stream 刪除指定位置嘅文字。
 * @param {ArrayBuffer} arrayBuffer 原 PDF
 * @param {Object} opts
 *   targetsByPage : Array<Array<{ id, kind:"text"|"box", text, rects:[{x1,y1,x2,y2}] }>>
 *   onProgress    : (msg, pct) => {}
 */
async function deleteText(arrayBuffer, opts) {
  opts = opts || {};
  const P = root.PDFLib;
  if (!P) throw new Error("未載入 pdf-lib");
  const onProgress = opts.onProgress || (() => {});
  const targetsByPage = opts.targetsByPage || [];

  const doc = await P.PDFDocument.load(arrayBuffer, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();
  const pageFilter = Array.isArray(opts.pageIndices) ? new Set(opts.pageIndices) : null;

  const stats = {
    pagesTouched: 0,
    removedGlyphs: 0,
    trueDeletedIds: [],
    fallbackIds: [],
    fallbackReasons: {},
  };

  for (let pi = 0; pi < pages.length; pi++) {
    if (pageFilter && !pageFilter.has(pi)) continue;
    const pageTargets = targetsByPage[pi];
    if (!pageTargets || !pageTargets.length) continue;

    onProgress(`底層刪字：處理緊第 ${pi + 1} / ${pages.length} 頁…`, pi / pages.length * 0.9);
    const page = pages[pi];
    const pageRes = getResources(P, ctx, page.node);

    // 追蹤每個 target 命中情況
    const hitMap = new Map(); // id -> { count, nonWsCount, hasInvisible }
    for (const t of pageTargets) hitMap.set(t.id, { count: 0, nonWsCount: 0, hasInvisible: false });

    let pageStreamTouched = false;
    const seenForms = new Set();
    const queue = [{ kind: "page", page, res: pageRes, baseCtm: [1, 0, 0, 1, 0, 0], depth: 0 }];

    while (queue.length) {
      const tgt = queue.shift();
      let bytes = null;
      try {
        if (tgt.kind === "form") {
          bytes = P.decodePDFRawStream(tgt.stream).decode();
        } else {
          const contents = page.node.Contents();
          if (!contents) continue;
          if (contents instanceof P.PDFArray) {
            const chunks = [];
            let total = 0;
            for (let k = 0; k < contents.size(); k++) {
              const st = ctx.lookup(contents.get(k));
              if (!st) continue;
              const b = st instanceof P.PDFRawStream ? P.decodePDFRawStream(st).decode() : st.getContents();
              chunks.push(b); total += b.length + 1;
            }
            bytes = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { bytes.set(c, off); off += c.length; bytes[off++] = 0x0a; }
          } else {
            const st = ctx.lookup(contents);
            if (!st) continue;
            bytes = st instanceof P.PDFRawStream ? P.decodePDFRawStream(st).decode() : st.getContents();
          }
        }
      } catch (e) { continue; }
      if (!bytes || !bytes.length) continue;

      const fontInfos = new Map();
      const fontsDict = tgt.res ? look(P, tgt.res, "Font", P.PDFDict) : null;
      if (fontsDict) {
        for (const [key, val] of fontsDict.entries()) {
          const nm = key.asString().replace(/^\//, "");
          const fi = await readFontInfo(P, ctx, val);
          if (fi) fontInfos.set(nm, fi);
        }
      }

      const { shows, formCalls } = scanStreamForDelete(bytes, fontInfos, tgt.baseCtm);

      // 將呢層呼叫到嘅 Form XObject 排入佇列（連準確 CTM）
      if (tgt.res && tgt.depth < 5) {
        const nextForms = [];
        collectFormXObjectsWithCtm(P, ctx, tgt.res, formCalls, seenForms, nextForms, tgt.depth + 1);
        for (const nf of nextForms) { nf.depth = tgt.depth + 1; queue.push(nf); }
      }

      if (!shows.length) continue;

      let touched = 0;
      for (const rec of shows) {
        for (const it of rec.items) {
          if (it.kind !== "glyph") continue;
          for (const pt of pageTargets) {
            if (!pt.rects || !pt.rects.length) continue;
            let hit = false;
            for (const r of pt.rects) {
              if (glyphHitsRect(it, r)) { hit = true; break; }
            }
            if (hit) {
              const hm = hitMap.get(pt.id);
              hm.count++;
              if (!it.ch || it.ch.trim()) hm.nonWsCount++;
              if (it.tr === 3) hm.hasInvisible = true;
              if (!it.del) {
                it.del = true;
                rec._dirty = true;
                touched++;
                stats.removedGlyphs++;
              }
            }
          }
        }
      }

      if (!touched) continue;

      const edits = [];
      for (const rec of shows) {
        if (!rec._dirty) continue;
        edits.push({ start: rec.start, end: rec.end, text: buildDeleteReplacement(rec) });
      }
      edits.sort((a, b) => a.start - b.start);

      let outStr = "", cursor = 0;
      for (const ed of edits) {
        if (ed.start < cursor) continue;
        outStr += bytesToLatin1(bytes, cursor, ed.start);
        outStr += ed.text;
        cursor = ed.end;
      }
      outStr += bytesToLatin1(bytes, cursor, bytes.length);
      const newBytes = latin1ToBytes(outStr);
      const newStream = ctx.flateStream(newBytes);

      if (tgt.kind === "form") {
        for (const [k, v] of tgt.stream.dict.entries()) {
          const kn = k.asString();
          if (kn === "/Length" || kn === "/Filter" || kn === "/DecodeParms") continue;
          newStream.dict.set(k, v);
        }
        ctx.assign(tgt.ref, newStream);
      } else {
        page.node.set(P.PDFName.of("Contents"), ctx.register(newStream));
      }
      pageStreamTouched = true;
    }

    if (pageStreamTouched) stats.pagesTouched++;

    // 結算每個 target 係真刪除成功，定係需要 fallback（遮蓋／轉圖）
    for (const pt of pageTargets) {
      const hm = hitMap.get(pt.id);
      const expectedNonWs = pt.text ? [...pt.text.replace(/\s+/g, "")].length : 0;

      if (pt.kind === "box") {
        // 框選擦除：無論有冇刪到底層字，一律交俾視覺擦除確保圖片／掃描像素都乾淨
        if (hm.count > 0) stats.trueDeletedIds.push(pt.id);
        stats.fallbackIds.push(pt.id);
        stats.fallbackReasons[pt.id] = hm.count > 0 ? "box-and-text" : "box-visual";
      } else if (hm.count === 0) {
        stats.fallbackIds.push(pt.id);
        stats.fallbackReasons[pt.id] = "no-stream-glyphs";
      } else if (hm.hasInvisible) {
        // 隱形 OCR 文字層（Tr=3）：文字層已刪，但底層掃描圖像素仲喺度 → 需要視覺擦除
        stats.trueDeletedIds.push(pt.id);
        stats.fallbackIds.push(pt.id);
        stats.fallbackReasons[pt.id] = "invisible-ocr";
      } else if (expectedNonWs >= 3 && hm.nonWsCount < Math.ceil(expectedNonWs * 0.4)) {
        // 只匹配到極少數字符（可能部分係特殊字型／圖片字）→ 加保險遮蓋
        stats.trueDeletedIds.push(pt.id);
        stats.fallbackIds.push(pt.id);
        stats.fallbackReasons[pt.id] = "partial-match";
      } else {
        stats.trueDeletedIds.push(pt.id);
      }
    }
  }

  onProgress("儲存緊底層改動…", 0.95);
  const outBytes = await doc.save({ useObjectStreams: false });
  return { bytes: outBytes, stats };
}

/* ---------- 11. 純前端無損 PDF 解密引擎（RC4 / AES-128 / AES-256） ----------
   支援 Standard Security Handler：
     • V=1/2 (R=2/3) ：RC4-40 / RC4-128（最常見嘅權限受限 PDF，如 mPDF / Word）
     • V=4   (R=4)   ：RC4-128 / AES-128-CBC（含 /CF、/StmF、/StrF、/EncryptMetadata）
     • V=5   (R=5/6) ：AES-256-CBC（PDF 1.7 Ext3 / PDF 2.0 Algorithm 2.B）
     • 同時兼容傳統 xref 表格與 PDF 1.5+ /ObjStm + /XRef 壓縮交叉索引流。
   全部喺瀏覽器本機運算，零外部依賴，100% 保留原有高清矢量字型、音符與文字層。
   --------------------------------------------------------------------- */
const PDF_PWD_PAD = new Uint8Array([
  0x28,0xBF,0x4E,0x5E,0x4E,0x75,0x8A,0x41,0x64,0x00,0x4E,0x56,0xFF,0xFA,0x01,0x08,
  0x2E,0x2E,0x00,0xB6,0xD0,0x68,0x3E,0x80,0x2F,0x0C,0xA9,0xFE,0x64,0x53,0x69,0x7A
]);

function concatU8(arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

function u8Eq(a, b, n) {
  const len = n == null ? Math.min(a.length, b.length) : n;
  if (a.length < len || b.length < len) return false;
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
  return true;
}

function bytesToHex(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).toUpperCase().padStart(2, "0");
  return s;
}

function hexToBytes(hex) {
  const clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  const padded = (clean.length & 1) ? clean + "0" : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.substr(i * 2, 2), 16);
  return out;
}

function unescapePdfLiteral(str) {
  const out = [];
  const n = str.length;
  let i = 0;
  while (i < n) {
    const b = str.charCodeAt(i) & 0xff;
    if (b === 0x5c) {
      i++;
      if (i >= n) break;
      const e = str.charCodeAt(i) & 0xff;
      if (e >= 0x30 && e <= 0x37) {
        let oct = "", k = 0;
        while (k < 3 && i < n) {
          const ch = str.charCodeAt(i) & 0xff;
          if (ch < 0x30 || ch > 0x37) break;
          oct += String.fromCharCode(ch);
          i++; k++;
        }
        out.push(parseInt(oct, 8) & 0xff);
        continue;
      }
      if (e === 0x6e) out.push(10);
      else if (e === 0x72) out.push(13);
      else if (e === 0x74) out.push(9);
      else if (e === 0x62) out.push(8);
      else if (e === 0x66) out.push(12);
      else if (e === 0x0a) { /* 續行 */ }
      else if (e === 0x0d) { if (i + 1 < n && (str.charCodeAt(i + 1) & 0xff) === 0x0a) i++; }
      else out.push(e);
      i++;
    } else {
      out.push(b);
      i++;
    }
  }
  return Uint8Array.from(out);
}

function pdfStringObjToBytes(P, obj) {
  if (!obj) return new Uint8Array(0);
  if (obj instanceof P.PDFHexString) {
    if (typeof obj.asBytes === "function") return obj.asBytes();
    return hexToBytes(obj.asString());
  }
  if (obj instanceof P.PDFString) {
    return unescapePdfLiteral(obj.asString());
  }
  return new Uint8Array(0);
}

/* --- RC4 --- */
function rc4Crypt(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  const klen = key.length;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % klen]) & 0xff;
    const t = S[i]; S[i] = S[j]; S[j] = t;
  }
  const out = new Uint8Array(data.length);
  let i = 0; j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + S[i]) & 0xff;
    const t = S[i]; S[i] = S[j]; S[j] = t;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 0xff];
  }
  return out;
}

/* --- MD5 --- */
const MD5_S = [
  7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
  5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
  4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
  6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21
];
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

function md5(data) {
  const len = data.length;
  const padLen = ((len + 8) >> 6) * 64 + 64;
  const msg = new Uint8Array(padLen);
  msg.set(data);
  msg[len] = 0x80;
  const dv = new DataView(msg.buffer);
  const bitLo = (len * 8) >>> 0;
  const bitHi = Math.floor(len / 0x20000000) >>> 0;
  dv.setUint32(padLen - 8, bitLo, true);
  dv.setUint32(padLen - 4, bitHi, true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padLen; off += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16)      { F = (B & C) | ((~B) & D); g = i; }
      else if (i < 32) { F = (D & B) | ((~D) & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D;            g = (3 * i + 5) & 15; }
      else             { F = C ^ (B | (~D));       g = (7 * i) & 15; }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const rot = ((F << MD5_S[i]) | (F >>> (32 - MD5_S[i]))) >>> 0;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
  return out;
}

/* --- SHA-256 --- */
const SHA256_K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
const SHA256_H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);

function sha256(data) {
  const len = data.length;
  const padLen = ((len + 8) >> 6) * 64 + 64;
  const msg = new Uint8Array(padLen);
  msg.set(data);
  msg[len] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(padLen - 8, Math.floor(len / 0x20000000) >>> 0, false);
  dv.setUint32(padLen - 4, (len * 8) >>> 0, false);

  const H = new Uint32Array(SHA256_H);
  const W = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15], w2 = W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
  return out;
}

/* --- SHA-384 / SHA-512（用於 PDF R=6 AES-256 驗證） --- */
const SHA512_K = [0x428a2f98d728ae22n,0x7137449123ef65cdn,0xb5c0fbcfec4d3b2fn,0xe9b5dba58189dbbcn,0x3956c25bf348b538n,0x59f111f1b605d019n,0x923f82a4af194f9bn,0xab1c5ed5da6d8118n,0xd807aa98a3030242n,0x12835b0145706fben,0x243185be4ee4b28cn,0x550c7dc3d5ffb4e2n,0x72be5d74f27b896fn,0x80deb1fe3b1696b1n,0x9bdc06a725c71235n,0xc19bf174cf692694n,0xe49b69c19ef14ad2n,0xefbe4786384f25e3n,0x0fc19dc68b8cd5b5n,0x240ca1cc77ac9c65n,0x2de92c6f592b0275n,0x4a7484aa6ea6e483n,0x5cb0a9dcbd41fbd4n,0x76f988da831153b5n,0x983e5152ee66dfabn,0xa831c66d2db43210n,0xb00327c898fb213fn,0xbf597fc7beef0ee4n,0xc6e00bf33da88fc2n,0xd5a79147930aa725n,0x06ca6351e003826fn,0x142929670a0e6e70n,0x27b70a8546d22ffcn,0x2e1b21385c26c926n,0x4d2c6dfc5ac42aedn,0x53380d139d95b3dfn,0x650a73548baf63den,0x766a0abb3c77b2a8n,0x81c2c92e47edaee6n,0x92722c851482353bn,0xa2bfe8a14cf10364n,0xa81a664bbc423001n,0xc24b8b70d0f89791n,0xc76c51a30654be30n,0xd192e819d6ef5218n,0xd69906245565a910n,0xf40e35855771202an,0x106aa07032bbd1b8n,0x19a4c116b8d2d0c8n,0x1e376c085141ab53n,0x2748774cdf8eeb99n,0x34b0bcb5e19b48a8n,0x391c0cb3c5c95a63n,0x4ed8aa4ae3418acbn,0x5b9cca4f7763e373n,0x682e6ff3d6b2b8a3n,0x748f82ee5defb2fcn,0x78a5636f43172f60n,0x84c87814a1f0ab72n,0x8cc702081a6439ecn,0x90befffa23631e28n,0xa4506cebde82bde9n,0xbef9a3f7b2c67915n,0xc67178f2e372532bn,0xca273eceea26619cn,0xd186b8c721c0c207n,0xeada7dd6cde0eb1en,0xf57d4f7fee6ed178n,0x06f067aa72176fban,0x0a637dc5a2c898a6n,0x113f9804bef90daen,0x1b710b35131c471bn,0x28db77f523047d84n,0x32caab7b40c72493n,0x3c9ebe0a15c9bebcn,0x431d67c49c100d4cn,0x4cc5d4becb3e42b6n,0x597f299cfc657e2an,0x5fcb6fab3ad6faecn,0x6c44198c4a475817n];
const SHA512_H = [0x6a09e667f3bcc908n,0xbb67ae8584caa73bn,0x3c6ef372fe94f82bn,0xa54ff53a5f1d36f1n,0x510e527fade682d1n,0x9b05688c2b3e6c1fn,0x1f83d9abfb41bd6bn,0x5be0cd19137e2179n];
const SHA384_H = [0xcbbb9d5dc1059ed8n,0x629a292a367cd507n,0x9159015a3070dd17n,0x152fecd8f70e5939n,0x67332667ffc00b31n,0x8eb44a8768581511n,0xdb0c2e0d64f98fa7n,0x47b5481dbefa4fa4n];
const U64_MASK = 0xffffffffffffffffn;

function sha512Family(data, is384) {
  const len = data.length;
  const padLen = ((len + 16) >> 7) * 128 + 128;
  const msg = new Uint8Array(padLen);
  msg.set(data);
  msg[len] = 0x80;
  const dv = new DataView(msg.buffer);
  const bits = BigInt(len) * 8n;
  dv.setBigUint64(padLen - 16, 0n, false);
  dv.setBigUint64(padLen - 8, bits, false);

  const H = (is384 ? SHA384_H : SHA512_H).slice();
  const W = new Array(80);
  const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & U64_MASK;

  for (let off = 0; off < padLen; off += 128) {
    for (let i = 0; i < 16; i++) W[i] = dv.getBigUint64(off + i * 8, false);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr(W[i - 15], 1n) ^ rotr(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
      const s1 = rotr(W[i - 2], 19n) ^ rotr(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & U64_MASK;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 80; i++) {
      const S1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n);
      const ch = (e & f) ^ ((~e & U64_MASK) & g);
      const t1 = (h + S1 + ch + SHA512_K[i] + W[i]) & U64_MASK;
      const S0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & U64_MASK;
      h = g; g = f; f = e; e = (d + t1) & U64_MASK; d = c; c = b; b = a; a = (t1 + t2) & U64_MASK;
    }
    H[0] = (H[0] + a) & U64_MASK; H[1] = (H[1] + b) & U64_MASK;
    H[2] = (H[2] + c) & U64_MASK; H[3] = (H[3] + d) & U64_MASK;
    H[4] = (H[4] + e) & U64_MASK; H[5] = (H[5] + f) & U64_MASK;
    H[6] = (H[6] + g) & U64_MASK; H[7] = (H[7] + h) & U64_MASK;
  }
  const words = is384 ? 6 : 8;
  const out = new Uint8Array(words * 8);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < words; i++) odv.setBigUint64(i * 8, H[i], false);
  return out;
}

/* --- AES-128 / AES-256（代數生成 S-box，零查表出錯風險） --- */
const AES_SBOX = new Uint8Array(256);
const AES_ISBOX = new Uint8Array(256);
(function initAesTables() {
  let p = 1, q = 1;
  AES_SBOX[0] = 0x63; AES_ISBOX[0x63] = 0;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= (q << 1) & 0xff; q ^= (q << 2) & 0xff; q ^= (q << 4) & 0xff;
    if (q & 0x80) q ^= 0x09;
    q &= 0xff;
    const x = q;
    const s = (x ^ ((x << 1) | (x >>> 7)) ^ ((x << 2) | (x >>> 6)) ^ ((x << 3) | (x >>> 5)) ^ ((x << 4) | (x >>> 4)) ^ 0x63) & 0xff;
    AES_SBOX[p] = s; AES_ISBOX[s] = p;
  } while (p !== 1);
})();

function gfMul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>>= 1;
  }
  return p;
}

function aesExpandKey(key) {
  const nk = key.length >>> 2;
  const nr = nk + 6;
  const w = new Uint32Array(4 * (nr + 1));
  for (let i = 0; i < nk; i++) {
    w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
  }
  let rcon = 1;
  for (let i = nk; i < w.length; i++) {
    let t = w[i - 1];
    if (i % nk === 0) {
      t = ((AES_SBOX[(t >>> 16) & 0xff] << 24) | (AES_SBOX[(t >>> 8) & 0xff] << 16) |
           (AES_SBOX[t & 0xff] << 8) | AES_SBOX[(t >>> 24) & 0xff]) >>> 0;
      t = (t ^ ((rcon << 24) >>> 0)) >>> 0;
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x1b : 0)) & 0xff;
    } else if (nk > 6 && i % nk === 4) {
      t = ((AES_SBOX[(t >>> 24) & 0xff] << 24) | (AES_SBOX[(t >>> 16) & 0xff] << 16) |
           (AES_SBOX[(t >>> 8) & 0xff] << 8) | AES_SBOX[t & 0xff]) >>> 0;
    }
    w[i] = (w[i - nk] ^ t) >>> 0;
  }
  return { w, nr };
}

function aesAddRk(s, w, rnd) {
  for (let c = 0; c < 4; c++) {
    const word = w[rnd * 4 + c];
    s[4 * c] ^= (word >>> 24) & 0xff;
    s[4 * c + 1] ^= (word >>> 16) & 0xff;
    s[4 * c + 2] ^= (word >>> 8) & 0xff;
    s[4 * c + 3] ^= word & 0xff;
  }
}

function aesEncryptBlock(src, off, dst, dstOff, ek) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = src[off + i];
  const { w, nr } = ek;
  aesAddRk(s, w, 0);
  for (let rnd = 1; rnd <= nr; rnd++) {
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (rnd < nr) {
      for (let c = 0; c < 4; c++) {
        const a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3];
        s[4 * c]     = gfMul(a0, 2) ^ gfMul(a1, 3) ^ a2 ^ a3;
        s[4 * c + 1] = a0 ^ gfMul(a1, 2) ^ gfMul(a2, 3) ^ a3;
        s[4 * c + 2] = a0 ^ a1 ^ gfMul(a2, 2) ^ gfMul(a3, 3);
        s[4 * c + 3] = gfMul(a0, 3) ^ a1 ^ a2 ^ gfMul(a3, 2);
      }
    }
    aesAddRk(s, w, rnd);
  }
  for (let i = 0; i < 16; i++) dst[dstOff + i] = s[i];
}

function aesDecryptBlock(src, off, dst, dstOff, ek) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = src[off + i];
  const { w, nr } = ek;
  aesAddRk(s, w, nr);
  for (let rnd = nr - 1; rnd >= 0; rnd--) {
    let t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
    for (let i = 0; i < 16; i++) s[i] = AES_ISBOX[s[i]];
    aesAddRk(s, w, rnd);
    if (rnd > 0) {
      for (let c = 0; c < 4; c++) {
        const a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3];
        s[4 * c]     = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
        s[4 * c + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
        s[4 * c + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
        s[4 * c + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
      }
    }
  }
  for (let i = 0; i < 16; i++) dst[dstOff + i] = s[i];
}

function aesCbcEncryptNoPad(key, iv, data) {
  const ek = aesExpandKey(key);
  const n = data.length & ~15;
  const out = new Uint8Array(n);
  const prev = new Uint8Array(iv);
  const blk = new Uint8Array(16);
  for (let off = 0; off < n; off += 16) {
    for (let i = 0; i < 16; i++) blk[i] = data[off + i] ^ prev[i];
    aesEncryptBlock(blk, 0, out, off, ek);
    prev.set(out.subarray(off, off + 16));
  }
  return out;
}

function aesCbcDecryptRaw(key, iv, data) {
  const ek = aesExpandKey(key);
  const n = data.length & ~15;
  const out = new Uint8Array(n);
  let prev = iv;
  const blk = new Uint8Array(16);
  for (let off = 0; off < n; off += 16) {
    aesDecryptBlock(data, off, blk, 0, ek);
    for (let i = 0; i < 16; i++) out[off + i] = blk[i] ^ prev[i];
    prev = data.subarray(off, off + 16);
  }
  return out;
}

function aesCbcDecryptPdf(key, data) {
  if (data.length < 32) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  const ct = data.subarray(16);
  const dec = aesCbcDecryptRaw(key, iv, ct);
  if (!dec.length) return dec;
  const pad = dec[dec.length - 1];
  if (pad >= 1 && pad <= 16 && dec.length >= pad) {
    let ok = true;
    for (let i = dec.length - pad; i < dec.length; i++) {
      if (dec[i] !== pad) { ok = false; break; }
    }
    if (ok) return dec.subarray(0, dec.length - pad);
  }
  return dec;
}

/* --- PDF Security Handler Key Derivation --- */
function padPwd32(pwdStr) {
  const raw = latin1ToBytes(String(pwdStr || ""));
  const out = new Uint8Array(32);
  const n = Math.min(32, raw.length);
  out.set(raw.subarray(0, n), 0);
  if (n < 32) out.set(PDF_PWD_PAD.subarray(0, 32 - n), n);
  return out;
}

function utf8BytesMax127(str) {
  const b = new TextEncoder().encode(String(str || ""));
  return b.length > 127 ? b.subarray(0, 127) : b;
}

function hashR6(pwdBytes, salt8, uKey) {
  let K = sha256(concatU8([pwdBytes, salt8, uKey]));
  let rnd = 0;
  while (true) {
    const unit = concatU8([pwdBytes, K, uKey]);
    const K1 = new Uint8Array(unit.length * 64);
    for (let i = 0; i < 64; i++) K1.set(unit, i * unit.length);
    const E = aesCbcEncryptNoPad(K.subarray(0, 16), K.subarray(16, 32), K1);
    let mod = 0;
    for (let i = 0; i < 16; i++) mod += E[i];
    mod %= 3;
    if (mod === 0) K = sha256(E);
    else if (mod === 1) K = sha512Family(E, true);
    else K = sha512Family(E, false);
    rnd++;
    if (rnd >= 64 && E[E.length - 1] <= rnd - 32) break;
    if (rnd > 512) break; // 安全上限
  }
  return K.subarray(0, 32);
}

function deriveFileKeyR234(enc, pwdBytes32) {
  const pBytes = new Uint8Array(4);
  new DataView(pBytes.buffer).setUint32(0, enc.P >>> 0, true);
  const parts = [pwdBytes32, enc.O.subarray(0, 32), pBytes, enc.ID0];
  if (enc.R >= 4 && !enc.encryptMetadata) parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  let digest = md5(concatU8(parts));
  const keyLen = enc.keyLenBytes;
  if (enc.R >= 3) {
    for (let i = 0; i < 50; i++) digest = md5(digest.subarray(0, keyLen));
  }
  return digest.subarray(0, keyLen);
}

function verifyUserKeyR234(enc, fileKey) {
  if (enc.R === 2) {
    return u8Eq(rc4Crypt(fileKey, PDF_PWD_PAD), enc.U, 32);
  }
  let check = rc4Crypt(fileKey, md5(concatU8([PDF_PWD_PAD, enc.ID0])));
  for (let i = 1; i <= 19; i++) {
    const ki = new Uint8Array(fileKey.length);
    for (let j = 0; j < fileKey.length; j++) ki[j] = fileKey[j] ^ i;
    check = rc4Crypt(ki, check);
  }
  return u8Eq(check, enc.U, 16);
}

function deriveFileKey(enc, passwordStr) {
  if (enc.R <= 4) {
    const padded = padPwd32(passwordStr);
    const fk = deriveFileKeyR234(enc, padded);
    if (verifyUserKeyR234(enc, fk)) return fk;

    // 若非空密碼，亦嘗試當作 Owner Password 驗證
    if (passwordStr) {
      let ok = md5(padded);
      if (enc.R >= 3) {
        for (let i = 0; i < 50; i++) ok = md5(ok);
      }
      const oKey = ok.subarray(0, enc.keyLenBytes);
      let recUser = enc.O.subarray(0, 32);
      if (enc.R === 2) {
        recUser = rc4Crypt(oKey, recUser);
      } else {
        for (let i = 19; i >= 0; i--) {
          const ki = new Uint8Array(oKey.length);
          for (let j = 0; j < oKey.length; j++) ki[j] = oKey[j] ^ i;
          recUser = rc4Crypt(ki, recUser);
        }
      }
      const fk2 = deriveFileKeyR234(enc, recUser);
      if (verifyUserKeyR234(enc, fk2)) return fk2;
    }
    return null;
  }

  // R=5 / R=6 (AES-256)
  const pwdBytes = utf8BytesMax127(passwordStr);
  const zeroIv = new Uint8Array(16);
  const empty = new Uint8Array(0);
  if (enc.R === 5) {
    if (enc.U.length >= 48 && enc.UE.length >= 32) {
      if (u8Eq(sha256(concatU8([pwdBytes, enc.U.subarray(32, 40)])), enc.U, 32)) {
        const k = sha256(concatU8([pwdBytes, enc.U.subarray(40, 48)]));
        return aesCbcDecryptRaw(k, zeroIv, enc.UE.subarray(0, 32));
      }
    }
    if (enc.O.length >= 48 && enc.OE.length >= 32) {
      if (u8Eq(sha256(concatU8([pwdBytes, enc.O.subarray(32, 40), enc.U.subarray(0, 48)])), enc.O, 32)) {
        const k = sha256(concatU8([pwdBytes, enc.O.subarray(40, 48), enc.U.subarray(0, 48)]));
        return aesCbcDecryptRaw(k, zeroIv, enc.OE.subarray(0, 32));
      }
    }
    return null;
  }

  if (enc.R === 6) {
    if (enc.U.length >= 48 && enc.UE.length >= 32) {
      if (u8Eq(hashR6(pwdBytes, enc.U.subarray(32, 40), empty), enc.U, 32)) {
        const k = hashR6(pwdBytes, enc.U.subarray(40, 48), empty);
        return aesCbcDecryptRaw(k, zeroIv, enc.UE.subarray(0, 32));
      }
    }
    if (enc.O.length >= 48 && enc.OE.length >= 32) {
      if (u8Eq(hashR6(pwdBytes, enc.O.subarray(32, 40), enc.U.subarray(0, 48)), enc.O, 32)) {
        const k = hashR6(pwdBytes, enc.O.subarray(40, 48), enc.U.subarray(0, 48));
        return aesCbcDecryptRaw(k, zeroIv, enc.OE.subarray(0, 32));
      }
    }
    return null;
  }
  return null;
}

function decryptObjBytes(data, fileKey, objNum, genNum, cfm) {
  if (!data || !data.length || cfm === "None") return data;
  if (cfm === "AESV3") return aesCbcDecryptPdf(fileKey, data);
  const suffix = cfm === "AESV2"
    ? new Uint8Array([objNum & 0xff, (objNum >> 8) & 0xff, (objNum >> 16) & 0xff, genNum & 0xff, (genNum >> 8) & 0xff, 0x73, 0x41, 0x6c, 0x54])
    : new Uint8Array([objNum & 0xff, (objNum >> 8) & 0xff, (objNum >> 16) & 0xff, genNum & 0xff, (genNum >> 8) & 0xff]);
  const objKey = md5(concatU8([fileKey, suffix])).subarray(0, Math.min(fileKey.length + 5, 16));
  return cfm === "AESV2" ? aesCbcDecryptPdf(objKey, data) : rc4Crypt(objKey, data);
}

function parseEncryptDictFromPdfLib(P, ctx) {
  const encRef = ctx.trailerInfo && ctx.trailerInfo.Encrypt;
  if (!encRef) return null;
  const dict = ctx.lookup(encRef, P.PDFDict);
  if (!dict) return null;
  const nameOf = o => (o && o.asString ? o.asString().replace(/^\//, "") : "");
  const filter = nameOf(look(P, dict, "Filter"));
  if (filter !== "Standard") return { unsupported: "非標準加密：" + (filter || "未知") };

  const numOf = (d, k, def) => { const v = look(P, d, k); return (v && v.asNumber) ? v.asNumber() : def; };
  const V = numOf(dict, "V", 1);
  const R = numOf(dict, "R", 2);
  const Pval = numOf(dict, "P", 0);
  const O = pdfStringObjToBytes(P, look(P, dict, "O"));
  const U = pdfStringObjToBytes(P, look(P, dict, "U"));
  const OE = pdfStringObjToBytes(P, look(P, dict, "OE"));
  const UE = pdfStringObjToBytes(P, look(P, dict, "UE"));
  const em = look(P, dict, "EncryptMetadata");
  const encryptMetadata = !(em && em === P.PDFBool.False);

  let ID0 = new Uint8Array(0);
  const idArr = ctx.trailerInfo && ctx.trailerInfo.ID ? ctx.lookup(ctx.trailerInfo.ID, P.PDFArray) : null;
  if (idArr && idArr.size() > 0) ID0 = pdfStringObjToBytes(P, ctx.lookup(idArr.get(0)));

  let keyLenBytes = V === 1 ? 5 : (V === 5 ? 32 : Math.round(numOf(dict, "Length", 40) / 8));
  let stmCfm = V === 5 ? "AESV3" : "V2";
  let strCfm = stmCfm;

  if (V === 4 || V === 5) {
    const cfDict = look(P, dict, "CF", P.PDFDict);
    const stmF = nameOf(look(P, dict, "StmF")) || "Identity";
    const strF = nameOf(look(P, dict, "StrF")) || "Identity";
    const resolveCfm = fname => {
      if (!fname || fname === "Identity") return "None";
      const cf = cfDict ? look(P, cfDict, fname, P.PDFDict) : null;
      if (!cf) return V === 5 ? "AESV3" : "V2";
      const cfm = nameOf(look(P, cf, "CFM")) || "None";
      const cl = numOf(cf, "Length", 0);
      if (cl > 0 && V === 4) keyLenBytes = cl > 32 ? Math.round(cl / 8) : cl;
      return cfm;
    };
    if (cfDict) {
      stmCfm = resolveCfm(stmF);
      strCfm = resolveCfm(strF);
    }
  }
  if (V === 5) keyLenBytes = 32;
  if (keyLenBytes < 5) keyLenBytes = 5;

  return { encRef, V, R, P: Pval, O, U, OE, UE, ID0, encryptMetadata, keyLenBytes, stmCfm, strCfm };
}

/* --- 原始位元組預掃描：處理 PDF 1.5+ 含加密 /ObjStm 導致 pdf-lib 載入失敗嘅情況 --- */
function parseSimpleDictFromTokens(toks, startIdx) {
  const map = new Map();
  let i = startIdx;
  if (toks[i] && toks[i].t === "dictOpen") i++;
  while (i < toks.length && toks[i].t !== "dictClose") {
    const tk = toks[i];
    if (tk.t !== "name") { i++; continue; }
    const key = tk.v;
    i++;
    if (i >= toks.length) break;
    const val = toks[i];
    if (val.t === "dictOpen") {
      const sub = parseSimpleDictFromTokens(toks, i);
      map.set(key, sub.dict);
      i = sub.next;
    } else if (val.t === "arrOpen") {
      const arr = [];
      i++;
      while (i < toks.length && toks[i].t !== "arrClose") { arr.push(toks[i]); i++; }
      if (i < toks.length) i++;
      map.set(key, arr);
    } else {
      map.set(key, val);
      i++;
    }
  }
  if (i < toks.length && toks[i].t === "dictClose") i++;
  return { dict: map, next: i };
}

function parseEncryptFromRaw(u8) {
  const latin = bytesToLatin1(u8, 0, u8.length);
  const encMatches = [...latin.matchAll(/(\d+)\s+(\d+)\s+obj\s*<<([\s\S]{10,2000}?)>>/g)];
  let encDict = null;
  for (let k = encMatches.length - 1; k >= 0; k--) {
    const body = encMatches[k][3];
    if (/\/Filter\s*\/Standard\b/.test(body) && /\/O\b/.test(body) && /\/U\b/.test(body)) {
      const subU8 = latin1ToBytes("<<" + body + ">>");
      encDict = parseSimpleDictFromTokens(tokenize(subU8), 0).dict;
      break;
    }
  }
  if (!encDict) return null;

  let ID0 = new Uint8Array(0);
  const idMatches = [...latin.matchAll(/\/ID\s*\[\s*(<[^>]*>|\([^)]*\))/g)];
  if (idMatches.length) {
    const rawId = idMatches[idMatches.length - 1][1];
    if (rawId.startsWith("<")) ID0 = hexToBytes(rawId.slice(1, -1));
    else ID0 = unescapePdfLiteral(rawId.slice(1, -1));
  }

  const getNum = (d, k, def) => { const v = d.get(k); return (v && v.t === "num") ? v.v : def; };
  const getBytes = (d, k) => { const v = d.get(k); return (v && (v.t === "str" || v.t === "hex")) ? v.v : new Uint8Array(0); };
  const getName = (d, k) => { const v = d.get(k); return (v && v.t === "name") ? v.v : ""; };

  const V = getNum(encDict, "V", 1);
  const R = getNum(encDict, "R", 2);
  const Pval = getNum(encDict, "P", 0);
  const O = getBytes(encDict, "O");
  const U = getBytes(encDict, "U");
  const OE = getBytes(encDict, "OE");
  const UE = getBytes(encDict, "UE");
  const em = encDict.get("EncryptMetadata");
  const encryptMetadata = !(em && em.t === "op" && em.v === "false");
  let keyLenBytes = V === 1 ? 5 : (V === 5 ? 32 : Math.round(getNum(encDict, "Length", 40) / 8));
  let stmCfm = V === 5 ? "AESV3" : "V2";
  let strCfm = stmCfm;

  if ((V === 4 || V === 5) && encDict.get("CF") instanceof Map) {
    const cfMap = encDict.get("CF");
    const stmF = getName(encDict, "StmF") || "Identity";
    const strF = getName(encDict, "StrF") || "Identity";
    const resCfm = fname => {
      if (!fname || fname === "Identity") return "None";
      const sub = cfMap.get(fname);
      if (!(sub instanceof Map)) return V === 5 ? "AESV3" : "V2";
      const cfm = getName(sub, "CFM") || "None";
      const cl = getNum(sub, "Length", 0);
      if (cl > 0 && V === 4) keyLenBytes = cl > 32 ? Math.round(cl / 8) : cl;
      return cfm;
    };
    stmCfm = resCfm(stmF);
    strCfm = resCfm(strF);
  }
  if (V === 5) keyLenBytes = 32;
  if (keyLenBytes < 5) keyLenBytes = 5;
  return { V, R, P: Pval, O, U, OE, UE, ID0, encryptMetadata, keyLenBytes, stmCfm, strCfm };
}

/* 原位解密所有 /ObjStm（唔改變任何 byte offset），同時收集 /ObjStm 入面所有物件編號（呢啲物件字串原本冇加密） */
async function preDecryptObjStmsInPlace(u8, enc, fileKey) {
  const patched = u8.slice(0);
  const latin = bytesToLatin1(u8, 0, u8.length);
  const preDecryptedStreamObjNums = new Set();
  const objStmMemberNums = new Set();

  const re = /(\d+)\s+(\d+)\s+obj\s*<<([\s\S]{1,1200}?)>>\s*stream(\r\n|\n|\r)/g;
  let m;
  while ((m = re.exec(latin))) {
    const objNum = parseInt(m[1], 10);
    const genNum = parseInt(m[2], 10);
    const dictStr = m[3];
    if (!/\/Type\s*\/ObjStm\b/.test(dictStr)) continue;
    const lenMatch = /\/Length\s+(\d+)/.exec(dictStr);
    if (!lenMatch) continue;
    const origLen = parseInt(lenMatch[1], 10);
    const streamStart = m.index + m[0].length;
    if (streamStart + origLen > u8.length) continue;

    const encStream = u8.subarray(streamStart, streamStart + origLen);
    const decStream = decryptObjBytes(encStream, fileKey, objNum, genNum, enc.stmCfm);
    if (decStream.length > origLen) continue;

    // 寫回原位並補空白，保持全檔所有 byte offset 絲毫不變
    patched.set(decStream, streamStart);
    for (let k = decStream.length; k < origLen; k++) patched[streamStart + k] = 0x20;

    // 更新 /Length（同樣補空白維持 byte offset 不變）
    const dictAbsStart = m.index + m[0].indexOf("<<") + 2;
    const oldLenTok = lenMatch[0];
    const newLenTok = "/Length " + String(decStream.length);
    if (newLenTok.length <= oldLenTok.length) {
      const lenPos = dictAbsStart + lenMatch.index;
      const paddedTok = newLenTok.padEnd(oldLenTok.length, " ");
      patched.set(latin1ToBytes(paddedTok), lenPos);
    }
    preDecryptedStreamObjNums.add(objNum);

    // 解析 /ObjStm 內含嘅物件編號（PDF spec 7.6.1：ObjStm 入面嘅物件字串冇另外加密）
    const nMatch = /\/N\s+(\d+)/.exec(dictStr);
    const countN = nMatch ? parseInt(nMatch[1], 10) : 0;
    if (countN > 0) {
      try {
        let plain = decStream;
        if (/\/FlateDecode\b/.test(dictStr) && typeof DecompressionStream === "function") {
          const ds = new DecompressionStream("deflate");
          const wr = ds.writable.getWriter();
          wr.write(decStream); wr.close();
          plain = new Uint8Array(await new Response(ds.readable).arrayBuffer());
        }
        const headerStr = bytesToLatin1(plain, 0, Math.min(plain.length, 65536));
        const nums = headerStr.match(/\d+/g) || [];
        for (let k = 0; k < countN && k * 2 < nums.length; k++) {
          objStmMemberNums.add(parseInt(nums[k * 2], 10));
        }
      } catch (e) { /* 若解壓失敗則略過 */ }
    }
  }
  return { patched, preDecryptedStreamObjNums, objStmMemberNums };
}

/**
 * 無損解密受保護 / 受限制 PDF（保留高清矢量內容、字型同文字層）。
 * @param {ArrayBuffer} arrayBuffer 原始 PDF
 * @param {Object} opts
 *   password : string（預設 ""，適用冇開啟密碼嘅權限受限 PDF）
 *   onProgress : (msg) => {}
 * @returns {Promise<{ok:boolean, bytes?:Uint8Array, wasEncrypted?:boolean, needPassword?:boolean, algorithm?:string, error?:string}>}
 */
async function decryptPdf(arrayBuffer, opts) {
  opts = opts || {};
  const P = root.PDFLib;
  if (!P) throw new Error("未載入 pdf-lib");
  const password = opts.password == null ? "" : String(opts.password);
  const onProgress = opts.onProgress || (() => {});
  const u8 = new Uint8Array(arrayBuffer);

  let doc = null;
  let preDecryptedStreamObjNums = new Set();
  let objStmMemberNums = new Set();

  // 先直接用 pdf-lib 載入；若因加密 /ObjStm 失敗，自動執行原位 /ObjStm 預解密再載入
  try {
    doc = await P.PDFDocument.load(u8.slice(0), { ignoreEncryption: true, updateMetadata: false });
  } catch (loadErr) {
    const rawEnc = parseEncryptFromRaw(u8);
    if (!rawEnc) return { ok: false, error: "未能解析加密設定：" + (loadErr.message || loadErr) };
    const fk = deriveFileKey(rawEnc, password);
    if (!fk) return { ok: false, needPassword: true, error: "需要正確嘅開啟密碼" };
    onProgress("解開壓縮物件流…");
    const pre = await preDecryptObjStmsInPlace(u8, rawEnc, fk);
    preDecryptedStreamObjNums = pre.preDecryptedStreamObjNums;
    objStmMemberNums = pre.objStmMemberNums;
    try {
      doc = await P.PDFDocument.load(pre.patched, { ignoreEncryption: true, updateMetadata: false });
    } catch (e2) {
      return { ok: false, error: "無法讀取加密檔案結構：" + (e2.message || e2) };
    }
  }

  const ctx = doc.context;
  const enc = parseEncryptDictFromPdfLib(P, ctx);
  if (!enc) return { ok: true, wasEncrypted: false, bytes: u8 };
  if (enc.unsupported) return { ok: false, error: enc.unsupported };

  const fileKey = deriveFileKey(enc, password);
  if (!fileKey) return { ok: false, needPassword: true, error: "需要開啟密碼" };

  onProgress("正在無損解密 PDF 內容…");

  const encObjNum = (enc.encRef && enc.encRef.objectNumber != null) ? enc.encRef.objectNumber : -1;

  const decryptValue = (val, objNum, genNum) => {
    if (!val) return val;
    if (val instanceof P.PDFString || val instanceof P.PDFHexString) {
      if (enc.strCfm === "None") return val;
      const raw = pdfStringObjToBytes(P, val);
      const dec = decryptObjBytes(raw, fileKey, objNum, genNum, enc.strCfm);
      return P.PDFHexString.of(bytesToHex(dec));
    }
    if (val instanceof P.PDFArray) {
      for (let i = 0; i < val.size(); i++) {
        const el = val.get(i);
        const nv = decryptValue(el, objNum, genNum);
        if (nv !== el) val.set(i, nv);
      }
      return val;
    }
    if (val instanceof P.PDFDict) {
      for (const [k, v] of val.entries()) {
        const kn = k.asString();
        if (kn === "/ID") continue;
        const nv = decryptValue(v, objNum, genNum);
        if (nv !== v) val.set(k, nv);
      }
      return val;
    }
    return val;
  };

  const nameOf = o => (o && o.asString ? o.asString().replace(/^\//, "") : "");

  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const objNum = ref.objectNumber;
    const genNum = ref.generationNumber || 0;
    if (objNum === encObjNum) continue;
    if (objStmMemberNums.has(objNum)) continue; // 原本在 ObjStm 內，冇逐個加密

    if (obj instanceof P.PDFRawStream) {
      const typ = nameOf(look(P, obj.dict, "Type"));
      if (typ === "XRef") continue; // XRef stream 永不加密
      decryptValue(obj.dict, objNum, genNum);
      if (preDecryptedStreamObjNums.has(objNum)) continue;
      if (typ === "Metadata" && !enc.encryptMetadata) continue;

      // 檢查係咪有 /Filter /Crypt 指定 /Name /Identity
      let skipStream = (enc.stmCfm === "None");
      const flt = look(P, obj.dict, "Filter");
      if (flt && nameOf(flt) === "Crypt") {
        const dp = look(P, obj.dict, "DecodeParms", P.PDFDict);
        const cname = dp ? nameOf(look(P, dp, "Name")) : "Identity";
        if (!cname || cname === "Identity") skipStream = true;
        obj.dict.delete(P.PDFName.of("Filter"));
        obj.dict.delete(P.PDFName.of("DecodeParms"));
      }
      if (!skipStream) {
        const dec = decryptObjBytes(obj.contents, fileKey, objNum, genNum, enc.stmCfm);
        obj.contents = dec;
        obj.dict.set(P.PDFName.of("Length"), P.PDFNumber.of(dec.length));
      }
    } else if (obj instanceof P.PDFDict || obj instanceof P.PDFArray) {
      decryptValue(obj, objNum, genNum);
    } else if (obj instanceof P.PDFString || obj instanceof P.PDFHexString) {
      if (enc.strCfm !== "None") {
        const dec = decryptObjBytes(pdfStringObjToBytes(P, obj), fileKey, objNum, genNum, enc.strCfm);
        ctx.assign(ref, P.PDFHexString.of(bytesToHex(dec)));
      }
    }
  }

  // 移除 /Encrypt 條目同 Encrypt 物件
  delete ctx.trailerInfo.Encrypt;
  if (enc.encRef && typeof ctx.delete === "function") {
    try { ctx.delete(enc.encRef); } catch (e) {}
  }

  onProgress("儲存無損解密後嘅 PDF…");
  const outBytes = await doc.save({ useObjectStreams: false });
  const alg = enc.stmCfm === "AESV3" ? "AES-256" : (enc.stmCfm === "AESV2" ? "AES-128" : ("RC4-" + (enc.keyLenBytes * 8)));
  return { ok: true, wasEncrypted: true, bytes: outBytes, algorithm: alg };
}

/* 由字型名估款式（估得中就中，估唔中就靠報告嗰張樣本圖） */
function guessStyle(name) {
  const n = String(name || "");
  if (/KT|Kai|楷/i.test(n)) return "楷";
  if (/SS|Song|Sung|Ming|Serif|Batang|宋|明/i.test(n)) return "宋／明";
  if (/HT|Hei|Gothic|Sans|黑/i.test(n)) return "黑";
  if (/Y[0-9]|Yuan|Round|圓|圆|POP|綜藝|综艺/i.test(n)) return "圓／綜藝";
  return "";
}

root.S2T = {
  convert, convertSequence, deleteText, decryptPdf, tokenize, parseToUnicode,
  isCJK, familyOf, fontFlavour, patchFontkitSubset, guessStyle,
};

})(typeof window !== "undefined" ? window : globalThis);
