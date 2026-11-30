/* =========================================================================
   SVG Studio — browser-based vector drawing application.
   SVG is the primary rendering + document format. No Canvas/WebGL surface.
   No dependencies. Classic script (works over file:// and http).
   ========================================================================= */
(function () {
  "use strict";

  var SVGNS = "http://www.w3.org/2000/svg";
  var STORAGE_KEY = "svg-studio-doc-v1";
  var MIN_ZOOM = 0.05, MAX_ZOOM = 64;
  var HANDLE = 8, ROT_OFFSET = 26;

  /* ----------------------------- utilities ----------------------------- */
  function num(v, d) { if (d == null) d = 0; if (v == null || v === "") return d; v = Number(v); return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : d; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function el(tag, attrs) {
    var e = document.createElementNS(SVGNS, tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function byId(id) { return document.getElementById(id); }
  var _idc = 1;
  function newId() { return "s" + (_idc++); }

  /* ------------------------------- matrix ------------------------------ */
  // affine {a,b,c,d,e,f}: (x,y) -> (a*x + c*y + e, b*x + d*y + f)
  var M = {
    identity: function () { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    mul: function (A, B) {
      return {
        a: A.a * B.a + A.c * B.b, b: A.b * B.a + A.d * B.b,
        c: A.a * B.c + A.c * B.d, d: A.b * B.c + A.d * B.d,
        e: A.a * B.e + A.c * B.f + A.e, f: A.b * B.e + A.d * B.f + A.f
      };
    },
    translate: function (x, y) { return { a: 1, b: 0, c: 0, d: 1, e: x, f: y }; },
    scale: function (sx, sy) { return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 }; },
    rotate: function (rad) { var c = Math.cos(rad), s = Math.sin(rad); return { a: c, b: s, c: -s, d: c, e: 0, f: 0 }; },
    apply: function (m, x, y) { return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f }; },
    invert: function (m) {
      var det = m.a * m.d - m.b * m.c;
      if (Math.abs(det) < 1e-12) return null;
      var ia = m.d / det, ib = -m.b / det, ic = -m.c / det, id = m.a / det;
      return { a: ia, b: ib, c: ic, d: id, e: -(ia * m.e + ic * m.f), f: -(ib * m.e + id * m.f) };
    },
    copy: function (m) { return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f }; },
    scaleAboutLocal: function (m, anchor, sx, sy) {
      // m' = m · T(anchor) · S(sx,sy) · T(-anchor)
      return M.mul(m, M.mul(M.translate(anchor.x, anchor.y), M.mul(M.scale(sx, sy), M.translate(-anchor.x, -anchor.y))));
    },
    rotateAboutWorld: function (m, center, rad) {
      return M.mul(M.mul(M.translate(center.x, center.y), M.mul(M.rotate(rad), M.translate(-center.x, -center.y))), m);
    },
    decompose: function (m) {
      var sx = Math.hypot(m.a, m.b), sy = Math.hypot(m.c, m.d);
      var rot = Math.atan2(m.b, m.a) * 180 / Math.PI;
      return { sx: sx, sy: sy, rotDeg: rot, tx: m.e, ty: m.f };
    },
    rebuild: function (tx, ty, rotDeg, sx, sy) {
      return M.mul(M.translate(tx, ty), M.mul(M.rotate(rotDeg * Math.PI / 180), M.scale(sx, sy)));
    },
    toString: function (m) { return "matrix(" + num(m.a) + " " + num(m.b) + " " + num(m.c) + " " + num(m.d) + " " + num(m.e) + " " + num(m.f) + ")"; }
  };

  /* ------------------------------ shapes ------------------------------- */
  function defStyle() {
    return {
      fill: "#4f8cff", stroke: "#1a1c22", strokeWidth: 1.5, opacity: 1,
      fillOpacity: 1, strokeOpacity: 1, strokeDasharray: "", strokeLinecap: "butt",
      strokeLinejoin: "miter", fillRule: "nonzero", fillNone: false, strokeNone: false
    };
  }
  function baseShape(type) {
    var s = defStyle();
    s.id = newId(); s.type = type; s.name = type; s.matrix = M.identity();
    return s;
  }
  function mkRect(x, y, w, h) { var s = baseShape("rect"); s.x = x; s.y = y; s.width = Math.max(0, w); s.height = Math.max(0, h); s.rx = 0; s.ry = 0; s.name = "Rectangle"; return s; }
  function mkEllipse(cx, cy, rx, ry) { var s = baseShape("ellipse"); s.cx = cx; s.cy = cy; s.rx = Math.max(0, rx); s.ry = Math.max(0, ry); s.name = "Ellipse"; return s; }
  function mkLine(x1, y1, x2, y2) { var s = baseShape("line"); s.x1 = x1; s.y1 = y1; s.x2 = x2; s.y2 = y2; s.fillNone = true; s.fill = "none"; s.name = "Line"; return s; }
  function mkPolygon(points) { var s = baseShape("polygon"); s.points = points || []; s.name = "Polygon"; return s; }
  function mkPath(nodes, closed) { var s = baseShape("path"); s.nodes = nodes || []; s.closed = !!closed; s.name = "Path"; return s; }
  function mkGroup(children) { var s = baseShape("group"); s.children = children || []; s.name = "Group"; return s; }

  /* ---------------------------- path model ----------------------------- */
  function node(x, y) { return { x: x, y: y, inX: x, inY: y, outX: x, outY: y, type: "corner" }; }
  function eq(a, b) { return Math.abs(a - b) < 1e-6; }

  function segIsLine(a, b) {
    return eq(a.outX, a.x) && eq(a.outY, a.y) && eq(b.inX, b.x) && eq(b.inY, b.y);
  }
  function pathDFromNodes(nodes, closed) {
    if (!nodes || !nodes.length) return "";
    var d = "M " + num(nodes[0].x) + " " + num(nodes[0].y);
    var n = nodes.length;
    var count = closed ? n : n - 1;
    for (var i = 0; i < count; i++) {
      var a = nodes[i], b = nodes[(i + 1) % n];
      if (segIsLine(a, b)) d += " L " + num(b.x) + " " + num(b.y);
      else d += " C " + num(a.outX) + " " + num(a.outY) + " " + num(b.inX) + " " + num(b.inY) + " " + num(b.x) + " " + num(b.y);
    }
    if (closed) d += " Z";
    return d;
  }

  /* ---- cubic helpers ---- */
  function cubicAt(p0, p1, p2, p3, t) {
    var mt = 1 - t;
    return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
  }
  function cubicExtrema(p0, p1, p2, p3) {
    // t in (0,1) where derivative = 0. derivative quadratic a t^2 + b t + c = 0
    var a = 3 * (-p0 + 3 * p1 - 3 * p2 + p3);
    var b = 6 * (p0 - 2 * p1 + p2);
    var c = 3 * (p1 - p0);
    var ts = [];
    if (Math.abs(a) < 1e-12) {
      if (Math.abs(b) > 1e-12) { var t = -c / b; if (t > 0 && t < 1) ts.push(t); }
    } else {
      var disc = b * b - 4 * a * c;
      if (disc >= 0) {
        var sq = Math.sqrt(disc);
        var t1 = (-b + sq) / (2 * a), t2 = (-b - sq) / (2 * a);
        if (t1 > 0 && t1 < 1) ts.push(t1);
        if (t2 > 0 && t2 < 1) ts.push(t2);
      }
    }
    return ts;
  }
  function cubicBBox(p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y) {
    var xs = [p0x, p3x], ys = [p0y, p3y];
    cubicExtrema(p0x, p1x, p2x, p3x).forEach(function (t) { xs.push(cubicAt(p0x, p1x, p2x, p3x, t)); });
    cubicExtrema(p0y, p1y, p2y, p3y).forEach(function (t) { ys.push(cubicAt(p0y, p1y, p2y, p3y, t)); });
    return { x0: Math.min.apply(null, xs), y0: Math.min.apply(null, ys), x1: Math.max.apply(null, xs), y1: Math.max.apply(null, ys) };
  }
  function splitCubic(p0, p1, p2, p3, t) {
    // de Casteljau split at t -> two cubics
    var ax = p0.x + (p1.x - p0.x) * t, ay = p0.y + (p1.y - p0.y) * t;
    var bx = p1.x + (p2.x - p1.x) * t, by = p1.y + (p2.y - p1.y) * t;
    var cx = p2.x + (p3.x - p2.x) * t, cy = p2.y + (p3.y - p2.y) * t;
    var dx = ax + (bx - ax) * t, dy = ay + (by - ay) * t;
    var ex = bx + (cx - bx) * t, ey = by + (cy - by) * t;
    var fx = dx + (ex - dx) * t, fy = dy + (ey - dy) * t;
    return {
      left: [p0, { x: ax, y: ay }, { x: dx, y: dy }, { x: fx, y: fy }],
      right: [{ x: fx, y: fy }, { x: ex, y: ey }, { x: cx, y: cy }, p3]
    };
  }

  /* ----------------------- SVG path `d` parser ------------------------- */
  function tokenizePath(d) {
    var re = /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g, m, out = [];
    while ((m = re.exec(d)) !== null) out.push(m[0]);
    return out;
  }
  function angleBetween(ux, uy, vx, vy) {
    var dot = ux * vx + uy * vy;
    var len = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy)) || 1;
    var ang = Math.acos(clamp(dot / len, -1, 1));
    if (ux * vy - uy * vx < 0) ang = -ang;
    return ang;
  }
  function arcToCubics(x1, y1, rx, ry, phiDeg, largeArc, sweep, x2, y2) {
    // returns array of cubic segments {c1x,c1y,c2x,c2y,x,y}
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (rx < 1e-9 || ry < 1e-9) return [{ c1x: x1, c1y: y1, c2x: x2, c2y: y2, x: x2, y: y2 }];
    if (eq(x1, x2) && eq(y1, y2)) return [];
    var phi = phiDeg * Math.PI / 180, cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
    var dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    var x1p = cosPhi * dx + sinPhi * dy, y1p = -sinPhi * dx + cosPhi * dy;
    var l = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry);
    if (l > 1) { var s = Math.sqrt(l); rx *= s; ry *= s; }
    var numr = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    var den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    var co = Math.sqrt(Math.max(0, numr / (den || 1)));
    if (largeArc === sweep) co = -co;
    var cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
    var cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
    var cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
    var theta1 = angleBetween(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    var dtheta = angleBetween((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI;
    if (sweep && dtheta < 0) dtheta += 2 * Math.PI;
    var segs = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2)));
    var per = dtheta / segs, k = 4 / 3 * Math.tan(per / 4);
    function map(px, py) { return { x: cx + cosPhi * rx * px - sinPhi * ry * py, y: cy + sinPhi * rx * px + cosPhi * ry * py }; }
    var out = [];
    for (var i = 0; i < segs; i++) {
      var a0 = theta1 + i * per, a1 = a0 + per;
      var cos0 = Math.cos(a0), sin0 = Math.sin(a0), cos1 = Math.cos(a1), sin1 = Math.sin(a1);
      var e0 = map(cos0, sin0), e1 = map(cos1, sin1);
      var c1 = map(cos0 - k * sin0, sin0 + k * cos0);
      var c2 = map(cos1 + k * sin1, sin1 - k * cos1);
      out.push({ c1x: c1.x, c1y: c1.y, c2x: c2.x, c2y: c2.y, x: e1.x, y: e1.y });
      // note: e0 used implicitly as segment start
      void e0;
    }
    return out;
  }

  function parsePathD(d) {
    // returns array of subpaths {nodes:[...], closed:bool}
    var tokens = tokenizePath(d || ""), i = 0;
    var subpaths = [], cur = null, curNode = null;
    var cx = 0, cy = 0, sx = 0, sy = 0, lastCmd = "", lastCtrlX = 0, lastCtrlY = 0;
    function isCmd(t) { return /^[a-zA-Z]$/.test(t); }
    function readNum() { var v = parseFloat(tokens[i++]); return Number.isFinite(v) ? v : 0; }
    function startSub(x, y) {
      cur = { nodes: [node(x, y)], closed: false }; subpaths.push(cur); curNode = cur.nodes[0]; sx = x; sy = y;
    }
    function lineTo(x, y) { curNode.outX = curNode.x; curNode.outY = curNode.y; var nd = node(x, y); cur.nodes.push(nd); curNode = nd; }
    function cubicTo(c1x, c1y, c2x, c2y, x, y) {
      curNode.outX = c1x; curNode.outY = c1y; var nd = node(x, y); nd.inX = c2x; nd.inY = c2y; cur.nodes.push(nd); curNode = nd;
    }
    while (i < tokens.length) {
      var cmd;
      if (isCmd(tokens[i])) { cmd = tokens[i++]; } else { cmd = lastCmd; if (!cmd) { i++; continue; } }
      var rel = cmd === cmd.toLowerCase();
      var C = cmd.toUpperCase();
      if (C === "M") {
        var x = readNum(), y = readNum(); if (rel) { x += cx; y += cy; }
        startSub(x, y); cx = x; cy = y; lastCmd = rel ? "l" : "L";
        lastCtrlX = cx; lastCtrlY = cy;
      } else if (C === "L") {
        x = readNum(); y = readNum(); if (rel) { x += cx; y += cy; }
        lineTo(x, y); cx = x; cy = y; lastCmd = cmd; lastCtrlX = cx; lastCtrlY = cy;
      } else if (C === "H") {
        x = readNum(); if (rel) x += cx; lineTo(x, cy); cx = x; lastCmd = cmd; lastCtrlX = cx; lastCtrlY = cy;
      } else if (C === "V") {
        y = readNum(); if (rel) y += cy; lineTo(cx, y); cy = y; lastCmd = cmd; lastCtrlX = cx; lastCtrlY = cy;
      } else if (C === "C") {
        var c1x = readNum(), c1y = readNum(), c2x = readNum(), c2y = readNum(); x = readNum(); y = readNum();
        if (rel) { c1x += cx; c1y += cy; c2x += cx; c2y += cy; x += cx; y += cy; }
        cubicTo(c1x, c1y, c2x, c2y, x, y); lastCtrlX = c2x; lastCtrlY = c2y; cx = x; cy = y; lastCmd = cmd;
      } else if (C === "S") {
        c2x = readNum(); c2y = readNum(); x = readNum(); y = readNum();
        if (rel) { c2x += cx; c2y += cy; x += cx; y += cy; }
        var r1x = cx, r1y = cy;
        if (lastCmd && lastCmd.toUpperCase() === "C" || lastCmd && lastCmd.toUpperCase() === "S") { r1x = 2 * cx - lastCtrlX; r1y = 2 * cy - lastCtrlY; }
        cubicTo(r1x, r1y, c2x, c2y, x, y); lastCtrlX = c2x; lastCtrlY = c2y; cx = x; cy = y; lastCmd = cmd;
      } else if (C === "Q") {
        var qx = readNum(), qy = readNum(); x = readNum(); y = readNum();
        if (rel) { qx += cx; qy += cy; x += cx; y += cy; }
        var k1x = cx + 2 / 3 * (qx - cx), k1y = cy + 2 / 3 * (qy - cy);
        var k2x = x + 2 / 3 * (qx - x), k2y = y + 2 / 3 * (qy - y);
        cubicTo(k1x, k1y, k2x, k2y, x, y); lastCtrlX = qx; lastCtrlY = qy; cx = x; cy = y; lastCmd = cmd;
      } else if (C === "T") {
        x = readNum(); y = readNum(); if (rel) { x += cx; y += cy; }
        var qx2 = cx, qy2 = cy;
        if (lastCmd && lastCmd.toUpperCase() === "Q" || lastCmd && lastCmd.toUpperCase() === "T") { qx2 = 2 * cx - lastCtrlX; qy2 = 2 * cy - lastCtrlY; }
        k1x = cx + 2 / 3 * (qx2 - cx); k1y = cy + 2 / 3 * (qy2 - cy);
        k2x = x + 2 / 3 * (qx2 - x); k2y = y + 2 / 3 * (qy2 - y);
        cubicTo(k1x, k1y, k2x, k2y, x, y); lastCtrlX = qx2; lastCtrlY = qy2; cx = x; cy = y; lastCmd = cmd;
      } else if (C === "A") {
        var rx = readNum(), ry = readNum(), xrot = readNum(), largeArc = readNum() ? 1 : 0, sweep = readNum() ? 1 : 0;
        x = readNum(); y = readNum(); if (rel) { x += cx; y += cy; }
        var arcs = arcToCubics(cx, cy, rx, ry, xrot, largeArc, sweep, x, y);
        for (var ai = 0; ai < arcs.length; ai++) { var a = arcs[ai]; cubicTo(a.c1x, a.c1y, a.c2x, a.c2y, a.x, a.y); }
        cx = x; cy = y; lastCmd = cmd; lastCtrlX = cx; lastCtrlY = cy;
      } else if (C === "Z") {
        if (cur) { cur.closed = true; /* merge duplicate end */ if (cur.nodes.length > 1) { var f = cur.nodes[0], last = cur.nodes[cur.nodes.length - 1]; if (eq(f.x, last.x) && eq(f.y, last.y) && last.type !== "smooth") { /* keep in-handle of first from last out? */ f.inX = last.inX; f.inY = last.inY; cur.nodes.pop(); } } }
        curNode = cur ? cur.nodes[cur.nodes.length - 1] : null;
        cx = sx; cy = sy; lastCmd = ""; lastCtrlX = cx; lastCtrlY = cy;
      } else { i++; }
    }
    return subpaths.filter(function (sp) { return sp.nodes.length >= 1; });
  }

  /* --------------------------- bounding boxes -------------------------- */
  function combineBBox(acc, b) {
    if (!b) return acc;
    if (!acc) return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    return { x0: Math.min(acc.x0, b.x0), y0: Math.min(acc.y0, b.y0), x1: Math.max(acc.x1, b.x1), y1: Math.max(acc.y1, b.y1) };
  }
  function transformBBox(m, b) {
    var pts = [M.apply(m, b.x0, b.y0), M.apply(m, b.x1, b.y0), M.apply(m, b.x1, b.y1), M.apply(m, b.x0, b.y1)];
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    return { x0: Math.min.apply(null, xs), y0: Math.min.apply(null, ys), x1: Math.max.apply(null, xs), y1: Math.max.apply(null, ys) };
  }
  function localBBoxOf(s) {
    if (s.type === "rect") { var x0 = Math.min(s.x, s.x + s.width), y0 = Math.min(s.y, s.y + s.height); return { x0: x0, y0: y0, x1: x0 + Math.abs(s.width), y1: y0 + Math.abs(s.height) }; }
    if (s.type === "ellipse") { return { x0: s.cx - s.rx, y0: s.cy - s.ry, x1: s.cx + s.rx, y1: s.cy + s.ry }; }
    if (s.type === "line") { return { x0: Math.min(s.x1, s.x2), y0: Math.min(s.y1, s.y2), x1: Math.max(s.x1, s.x2), y1: Math.max(s.y1, s.y2) }; }
    if (s.type === "polygon") {
      if (!s.points.length) return { x0: 0, y0: 0, x1: 0, y1: 0 };
      var xs = s.points.map(function (p) { return p[0]; }), ys = s.points.map(function (p) { return p[1]; });
      return { x0: Math.min.apply(null, xs), y0: Math.min.apply(null, ys), x1: Math.max.apply(null, xs), y1: Math.max.apply(null, ys) };
    }
    if (s.type === "path") { return pathLocalBBox(s); }
    if (s.type === "group") {
      var acc = null;
      (s.children || []).forEach(function (c) { acc = combineBBox(acc, transformBBox(c.matrix, localBBoxOf(c))); });
      return acc || { x0: 0, y0: 0, x1: 0, y1: 0 };
    }
    return { x0: 0, y0: 0, x1: 0, y1: 0 };
  }
  function pathLocalBBox(s) {
    var nodes = s.nodes || []; if (!nodes.length) return { x0: 0, y0: 0, x1: 0, y1: 0 };
    var acc = { x0: nodes[0].x, y0: nodes[0].y, x1: nodes[0].x, y1: nodes[0].y };
    var n = nodes.length, count = s.closed ? n : n - 1;
    function add(x, y) { acc.x0 = Math.min(acc.x0, x); acc.y0 = Math.min(acc.y0, y); acc.x1 = Math.max(acc.x1, x); acc.y1 = Math.max(acc.y1, y); }
    for (var i = 0; i < count; i++) {
      var a = nodes[i], b = nodes[(i + 1) % n];
      if (segIsLine(a, b)) { add(b.x, b.y); }
      else {
        var bb = cubicBBox(a.x, a.y, a.outX, a.outY, b.inX, b.inY, b.x, b.y);
        acc.x0 = Math.min(acc.x0, bb.x0); acc.y0 = Math.min(acc.y0, bb.y0); acc.x1 = Math.max(acc.x1, bb.x1); acc.y1 = Math.max(acc.y1, bb.y1);
      }
    }
    return acc;
  }

  /* --------------------------- scene graph ----------------------------- */
  var doc = null;
  var parentMap = new Map();
  var _idSeed = 1;

  function rebuildParents() {
    parentMap = new Map();
    function walk(list, parent) { list.forEach(function (s) { parentMap.set(s.id, parent); if (s.children) walk(s.children, s); }); }
    walk(doc.shapes, null);
  }
  function findById(id, list) {
    list = list || doc.shapes;
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (s.id === id) return s;
      if (s.children) { var f = findById(id, s.children); if (f) return f; }
    }
    return null;
  }
  function parentOf(shape) { return parentMap.get(shape.id) || null; }
  function siblingsOf(shape) { var p = parentOf(shape); return p ? p.children : doc.shapes; }
  function worldMatrixOf(shape) {
    var m = M.identity(), chain = [], p = shape;
    while (p) { chain.push(p); p = parentMap.get(p.id); }
    for (var i = chain.length - 1; i >= 0; i--) m = M.mul(m, chain[i].matrix);
    return m;
  }
  function worldAABB(shape) { return transformBBox(worldMatrixOf(shape), localBBoxOf(shape)); }
  function parentWorldOf(shape) { var p = parentOf(shape); return p ? worldMatrixOf(p) : M.identity(); }
  // apply a world-space affine W to a shape (converting into its parent's coordinate space)
  function worldTransformShape(shape, W) {
    var pw = parentWorldOf(shape), pinv = M.invert(pw) || M.identity();
    shape.matrix = M.mul(pinv, M.mul(W, M.mul(pw, shape.matrix)));
  }
  function worldCenter(shape) {
    var b = localBBoxOf(shape), m = worldMatrixOf(shape);
    return M.apply(m, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  }

  /* --------------------------- clone / (de)serialize ------------------- */
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  /* ------------------------------ history ------------------------------ */
  var history = { undo: [], redo: [], max: 120 };
  var selection = [];

  function snapshot() { return JSON.stringify({ doc: doc, sel: selection }); }
  function checkpoint() { history.undo.push(snapshot()); if (history.undo.length > history.max) history.undo.shift(); history.redo.length = 0; }
  function restore(str) { var s = JSON.parse(str); doc = s.doc; selection = (s.sel || []).filter(function (id) { return !!findById(id); }); rebuildParents(); }
  function undo() { if (!history.undo.length) return; history.redo.push(snapshot()); restore(history.undo.pop()); render(); scheduleAutosave(); notify("Undo"); }
  function redo() { if (!history.redo.length) return; history.undo.push(snapshot()); restore(history.redo.pop()); render(); scheduleAutosave(); notify("Redo"); }
  // commit a mutation: checkpoint first, then run fn
  function commit(fn) { checkpoint(); fn(); render(); scheduleAutosave(); }

  /* ------------------------------ rendering ---------------------------- */
  function applyStyle(e, s) {
    e.setAttribute("fill", s.fillNone ? "none" : (s.fill || "none"));
    e.setAttribute("stroke", s.strokeNone ? "none" : (s.stroke || "none"));
    e.setAttribute("stroke-width", num(s.strokeWidth));
    e.setAttribute("opacity", num(s.opacity, 1));
    e.setAttribute("fill-opacity", num(s.fillOpacity, 1));
    e.setAttribute("stroke-opacity", num(s.strokeOpacity, 1));
    if (s.strokeDasharray) e.setAttribute("stroke-dasharray", s.strokeDasharray); else e.removeAttribute("stroke-dasharray");
    e.setAttribute("stroke-linecap", s.strokeLinecap || "butt");
    e.setAttribute("stroke-linejoin", s.strokeLinejoin || "miter");
    e.setAttribute("fill-rule", s.fillRule || "nonzero");
  }
  function renderShapeEl(s, nested) {
    var e;
    if (s.type === "rect") { e = el("rect", { x: num(s.x), y: num(s.y), width: num(Math.abs(s.width)), height: num(Math.abs(s.height)) }); if (s.rx) e.setAttribute("rx", num(s.rx)); if (s.ry) e.setAttribute("ry", num(s.ry || s.rx)); }
    else if (s.type === "ellipse") { e = el("ellipse", { cx: num(s.cx), cy: num(s.cy), rx: num(s.rx), ry: num(s.ry) }); }
    else if (s.type === "line") { e = el("line", { x1: num(s.x1), y1: num(s.y1), x2: num(s.x2), y2: num(s.y2) }); }
    else if (s.type === "polygon") { e = el("polygon", { points: (s.points || []).map(function (p) { return num(p[0]) + "," + num(p[1]); }).join(" ") }); }
    else if (s.type === "path") { e = el("path", { d: pathDFromNodes(s.nodes, s.closed) }); }
    else if (s.type === "group") {
      e = el("g", {});
      (s.children || []).forEach(function (c) { e.appendChild(renderShapeEl(c, true)); });
    } else { e = el("g", {}); }
    if (s.type !== "group") applyStyle(e, s); else { e.setAttribute("opacity", num(s.opacity, 1)); }
    e.setAttribute("transform", M.toString(s.matrix));
    if (!nested) { e.setAttribute("class", "shp"); e.setAttribute("data-id", s.id); e.setAttribute("data-type", s.type); }
    if (s.name) { var t = el("title", {}); t.textContent = s.name; e.appendChild(t); }
    return e;
  }

  var view = { panX: 40, panY: 40, zoom: 1 };
  function applyView() { byId("world").setAttribute("transform", "translate(" + num(view.panX) + " " + num(view.panY) + ") scale(" + num(view.zoom) + ")"); byId("zoomLabel").textContent = Math.round(view.zoom * 100) + "%"; byId("statusZoom").textContent = Math.round(view.zoom * 100) + "%"; }

  function render() {
    rebuildParents();
    var world = byId("world"); world.innerHTML = "";
    if (doc.background) world.appendChild(el("rect", { x: 0, y: 0, width: num(doc.width), height: num(doc.height), fill: doc.background, class: "doc-bg" }));
    doc.shapes.forEach(function (s) { world.appendChild(renderShapeEl(s)); });
    applyView();
    renderOverlay();
    renderInspector();
    renderLayers();
    renderStatus();
    updateUndoButtons();
  }

  /* ----------------------- coordinate conversion ----------------------- */
  function stageEl() { return byId("stage"); }
  function clientToWorld(clientX, clientY) {
    var stage = stageEl(), world = byId("world");
    var pt = stage.createSVGPoint(); pt.x = clientX; pt.y = clientY;
    var ctm = world.getScreenCTM(); if (!ctm) return { x: 0, y: 0 };
    var inv = ctm.inverse(); var p = pt.matrixTransform(inv);
    return { x: p.x, y: p.y };
  }
  function worldToScreen(w) {
    var stage = stageEl(), world = byId("world");
    var x = (w.x != null ? w.x : w[0]), y = (w.y != null ? w.y : w[1]);
    var pt = stage.createSVGPoint(); pt.x = x; pt.y = y;
    var ctm = world.getScreenCTM(); if (!ctm) return { x: 0, y: 0 };
    var s = pt.matrixTransform(ctm); var r = stage.getBoundingClientRect();
    return { x: s.x - r.left, y: s.y - r.top };
  }
  function eventWorld(e) { return clientToWorld(e.clientX, e.clientY); }
  function worldToLocal(shape, w) { var inv = M.invert(worldMatrixOf(shape)); return inv ? M.apply(inv, w.x, w.y) : { x: w.x, y: w.y }; }

  /* ------------------------------ overlay ------------------------------ */
  function selectedShapes() { return selection.map(function (id) { return findById(id); }).filter(Boolean); }

  function handleEl(x, y, name, kind) {
    var s = HANDLE;
    var r = el("rect", { x: num(x - s / 2), y: num(y - s / 2), width: s, height: s, rx: kind === "rotate" ? s : 1.5 });
    r.setAttribute("class", "handle" + (kind === "rotate" ? " handle-rotate" : ""));
    r.setAttribute("data-handle", name);
    r.setAttribute("fill", kind === "rotate" ? "#4f8cff" : "#fff");
    r.setAttribute("stroke", "#1a73e8"); r.setAttribute("stroke-width", "1.5");
    r.setAttribute("vector-effect", "non-scaling-stroke");
    r.style.cursor = kind === "rotate" ? "grab" : "pointer";
    return r;
  }
  var CURSORS = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize" };

  function renderOverlay() {
    var o = byId("overlay"); o.innerHTML = "";
    // in-progress creation previews
    if (drag && drag.mode === "create" && drag.preview) o.appendChild(drag.preview);
    renderPenPreview(o);
    renderPolygonPreview(o);

    if (nodeEditMode) { renderNodeOverlay(o); return; }

    var shapes = selectedShapes();
    if (!shapes.length) { renderMarquee(o); return; }

    // compute selection quad(s)
    var quads = [];
    if (shapes.length === 1) {
      var s = shapes[0], b = localBBoxOf(s), m = worldMatrixOf(s);
      var corners = [M.apply(m, b.x0, b.y0), M.apply(m, b.x1, b.y0), M.apply(m, b.x1, b.y1), M.apply(m, b.x0, b.y1)];
      quads.push(corners.map(worldToScreen));
    } else {
      var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); });
      if (acc) { var tl = worldToScreen({ x: acc.x0, y: acc.y0 }), br = worldToScreen({ x: acc.x1, y: acc.y1 }); quads.push([tl, { x: br.x, y: tl.y }, br, { x: tl.x, y: br.y }]); }
    }

    quads.forEach(function (q, qi) {
      var pts = q.map(function (p) { return num(p.x) + "," + num(p.y); }).join(" ");
      o.appendChild(el("polygon", { points: pts, fill: "none", stroke: "#1a73e8", "stroke-width": "1.5", "stroke-dasharray": shapes.length > 1 ? "4 3" : "0", class: "sel-box", "vector-effect": "non-scaling-stroke" }));
      if (qi === 0) addHandles(o, q);
    });

    // line endpoint handles
    if (shapes.length === 1 && shapes[0].type === "line") {
      var ln = shapes[0], m2 = worldMatrixOf(ln);
      var p1 = worldToScreen(M.apply(m2, ln.x1, ln.y1)), p2 = worldToScreen(M.apply(m2, ln.x2, ln.y2));
      o.appendChild(handleEl(p1.x, p1.y, "p1", "point")); o.appendChild(handleEl(p2.x, p2.y, "p2", "point"));
    }
    renderMarquee(o);
  }

  function addHandles(o, q) {
    // q = [nw,ne,se,sw] screen
    var nw = q[0], ne = q[1], se = q[2], sw = q[3];
    var n = mid(nw, ne), e = mid(ne, se), s = mid(se, sw), w = mid(sw, nw);
    var center = mid(nw, se);
    // rotation handle offset outward from north edge
    var dir = norm(sub(n, center)); var rot = { x: n.x + dir.x * ROT_OFFSET, y: n.y + dir.y * ROT_OFFSET };
    o.appendChild(el("line", { x1: num(n.x), y1: num(n.y), x2: num(rot.x), y2: num(rot.y), stroke: "#1a73e8", "stroke-width": "1.5", class: "rot-stem" }));
    // edges
    [["nw", nw], ["ne", ne], ["se", se], ["sw", sw]].forEach(function (h) { var el2 = handleEl(h[1].x, h[1].y, h[0], "corner"); el2.style.cursor = CURSORS[h[0]]; o.appendChild(el2); });
    [["n", n], ["e", e], ["s", s], ["w", w]].forEach(function (h) { var el2 = handleEl(h[1].x, h[1].y, h[0], "edge"); el2.style.cursor = CURSORS[h[0]]; o.appendChild(el2); });
    var rh = handleEl(rot.x, rot.y, "rotate", "rotate"); o.appendChild(rh);
  }
  function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function norm(v) { var l = Math.hypot(v.x, v.y) || 1; return { x: v.x / l, y: v.y / l }; }

  function renderMarquee(o) {
    if (drag && drag.mode === "marquee") {
      var a = worldToScreen(drag.startWorld), b = worldToScreen(drag.curWorld || drag.startWorld);
      var x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
      o.appendChild(el("rect", { x: num(x), y: num(y), width: num(w), height: num(h), fill: "rgba(79,140,255,.08)", stroke: "#4f8cff", "stroke-width": "1", "stroke-dasharray": "4 3", class: "marquee" }));
    }
  }

  /* ------------------------- pen / polygon preview --------------------- */
  var penState = null, polyState = null, nodeEditMode = false, selectedNode = -1;

  function renderPenPreview(o) {
    if (!penState || !penState.nodes.length) return;
    var wm = M.identity(); // pen nodes are in document space
    function sc(p) { return worldToScreen(p); }
    // path so far
    var ns = penState.nodes;
    var d = "M " + num(ns[0].x) + " " + num(ns[0].y);
    for (var i = 1; i < ns.length; i++) { var a = ns[i - 1], b = ns[i]; if (segIsLine(a, b)) d += " L " + num(b.x) + " " + num(b.y); else d += " C " + num(a.outX) + " " + num(a.outY) + " " + num(b.inX) + " " + num(b.inY) + " " + num(b.x) + " " + num(b.y); }
    // rubber band to cursor
    if (penState.cursor && !penState.closed) { var last = ns[ns.length - 1]; d += " L " + num(penState.cursor.x) + " " + num(penState.cursor.y); }
    var p = el("path", { d: d, fill: "none", stroke: "#1a73e8", "stroke-width": "1.5", class: "pen-preview" });
    // transform to screen manually: simpler—wrap in a screen-space group. We'll place raw via screen coords:
    // convert d points... easiest: rebuild d in screen space
    var sd = "M " + pt(ns[0]);
    for (i = 1; i < ns.length; i++) { a = ns[i - 1]; b = ns[i]; if (segIsLine(a, b)) sd += " L " + pt(b); else sd += " C " + ptS(a.outX, a.outY) + " " + ptS(b.inX, b.inY) + " " + pt(b); }
    if (penState.cursor && !penState.closed) sd += " L " + sc(penState.cursor).x + " " + sc(penState.cursor).y;
    function pt(n) { var s = sc(n); return num(s.x) + " " + num(s.y); }
    function ptS(x, y) { var s = sc({ x: x, y: y }); return num(s.x) + " " + num(s.y); }
    p.setAttribute("d", sd); p.removeAttribute("transform");
    o.appendChild(p);
    ns.forEach(function (n, idx) {
      var s = sc(n);
      o.appendChild(el("rect", { x: num(s.x - 3), y: num(s.y - 3), width: 6, height: 6, fill: idx === 0 ? "#4f8cff" : "#fff", stroke: "#1a73e8", "stroke-width": "1", class: "pen-node" }));
    });
  }
  function renderPolygonPreview(o) {
    if (!polyState || !polyState.points.length) return;
    var pts = polyState.points.map(function (p) { var s = worldToScreen(p); return num(s.x) + "," + num(s.y); });
    var cur = polyState.cursor ? worldToScreen(polyState.cursor) : null;
    var d = pts.join(" ") + (cur ? " " + num(cur.x) + "," + num(cur.y) : "");
    o.appendChild(el("polygon", { points: d, fill: "rgba(79,140,255,.06)", stroke: "#1a73e8", "stroke-width": "1.5", class: "poly-preview" }));
    polyState.points.forEach(function (p) { var s = worldToScreen(p); o.appendChild(el("rect", { x: num(s.x - 3), y: num(s.y - 3), width: 6, height: 6, fill: "#fff", stroke: "#1a73e8", "stroke-width": "1" })); });
  }

  /* ------------------------- node editing overlay ---------------------- */
  function renderNodeOverlay(o) {
    var shapes = selectedShapes();
    if (shapes.length !== 1 || shapes[0].type !== "path") return;
    var s = shapes[0], m = worldMatrixOf(s), nodes = s.nodes || [];
    function sc(x, y) { return worldToScreen(M.apply(m, x, y)); }
    // selection box faint
    var b = localBBoxOf(s); var q = [M.apply(m, b.x0, b.y0), M.apply(m, b.x1, b.y0), M.apply(m, b.x1, b.y1), M.apply(m, b.x0, b.y1)].map(worldToScreen);
    o.appendChild(el("polygon", { points: q.map(function (p) { return num(p.x) + "," + num(p.y); }).join(" "), fill: "none", stroke: "#1a73e8", "stroke-width": "1", "stroke-dasharray": "3 3" }));

    // insert-node midpoints on segments
    var n = nodes.length, count = s.closed ? n : n - 1;
    for (var i = 0; i < count; i++) {
      var a = nodes[i], b2 = nodes[(i + 1) % n], midpt;
      if (segIsLine(a, b2)) { midpt = sc((a.x + b2.x) / 2, (a.y + b2.y) / 2); }
      else { midpt = sc(cubicAt(a.x, a.outX, b2.inX, b2.x, 0.5), cubicAt(a.y, a.outY, b2.inY, b2.y, 0.5)); }
      var ins = el("rect", { x: num(midpt.x - 4), y: num(midpt.y - 4), width: 8, height: 8, fill: "#1a73e8", stroke: "#fff", "stroke-width": "1", class: "node-insert", "data-seg": i });
      ins.style.cursor = "copy"; o.appendChild(ins);
    }

    nodes.forEach(function (nd, idx) {
      var anchor = sc(nd.x, nd.y);
      // control handles
      var inP = sc(nd.inX, nd.inY), outP = sc(nd.outX, nd.outY);
      var hasIn = !eq(nd.inX, nd.x) || !eq(nd.inY, nd.y);
      var hasOut = !eq(nd.outX, nd.x) || !eq(nd.outY, nd.y);
      if (hasIn) { o.appendChild(el("line", { x1: num(anchor.x), y1: num(anchor.y), x2: num(inP.x), y2: num(inP.y), stroke: "#888", "stroke-width": "1" })); var hi = el("circle", { cx: num(inP.x), cy: num(inP.y), r: 4, fill: "#fff", stroke: "#1a73e8", "stroke-width": "1.5", class: "node-handle", "data-node": idx, "data-which": "in" }); o.appendChild(hi); }
      if (hasOut) { o.appendChild(el("line", { x1: num(anchor.x), y1: num(anchor.y), x2: num(outP.x), y2: num(outP.y), stroke: "#888", "stroke-width": "1" })); var ho = el("circle", { cx: num(outP.x), cy: num(outP.y), r: 4, fill: "#fff", stroke: "#1a73e8", "stroke-width": "1.5", class: "node-handle", "data-node": idx, "data-which": "out" }); o.appendChild(ho); }
      var anch = el("rect", { x: num(anchor.x - 4), y: num(anchor.y - 4), width: 8, height: 8, fill: idx === selectedNode ? "#4f8cff" : "#fff", stroke: "#1a73e8", "stroke-width": "1.5", class: "node-anchor", "data-node": idx });
      anch.style.cursor = "move"; o.appendChild(anch);
    });
  }

  /* ----------------------------- inspector ----------------------------- */
  function setVal(id, v, focusSafe) { var inp = byId(id); if (!inp) return; if (focusSafe !== false && document.activeElement === inp) return; inp.value = v; }
  function setChecked(id, v) { var inp = byId(id); if (inp) inp.checked = !!v; }
  function setDisabled(id, v) { var inp = byId(id); if (inp) inp.disabled = !!v; }

  function renderInspector() {
    var shapes = selectedShapes();
    var has = shapes.length > 0;
    byId("transformPanel").hidden = !has;
    byId("stylePanel").hidden = !has;
    byId("arrangePanel").hidden = !has;
    byId("rowName").hidden = !has;
    byId("rowRx").hidden = !(has && shapes.length === 1 && shapes[0].type === "rect");

    if (!has) { byId("selInfo").textContent = "No selection"; setDisabled("btnGroup", true); setDisabled("btnUngroup", true); byId("nodePanel").hidden = true; }
    else {
      var label = shapes.length === 1 ? (shapes[0].name || shapes[0].type) : shapes.length + " objects";
      byId("selInfo").textContent = label;
      setVal("propName", shapes.length === 1 ? shapes[0].name : "");
      setDisabled("btnGroup", shapes.length < 2);
      setDisabled("btnUngroup", !(shapes.length === 1 && shapes[0].type === "group"));
      // transform (single) or union (multi)
      var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); });
      var cx = acc ? acc.x0 : 0, cy = acc ? acc.y0 : 0, w = acc ? acc.x1 - acc.x0 : 0, h = acc ? acc.y1 - acc.y0 : 0;
      setVal("propX", round2(cx)); setVal("propY", round2(cy)); setVal("propW", round2(w)); setVal("propH", round2(h));
      var rot = shapes.length === 1 ? M.decompose(shapes[0].matrix).rotDeg : 0;
      setVal("propRot", round2(rot));
      if (shapes.length === 1 && shapes[0].type === "rect") setVal("propRx", round2(shapes[0].rx || 0));
      // style (from first)
      var s = shapes[0];
      setVal("propFill", colorVal(s.fill)); setVal("propFillHex", s.fillNone ? "none" : (s.fill || "")); setChecked("propFillNone", s.fillNone);
      setVal("propStroke", colorVal(s.stroke)); setVal("propStrokeHex", s.strokeNone ? "none" : (s.stroke || "")); setChecked("propStrokeNone", s.strokeNone);
      setVal("propStrokeWidth", round2(s.strokeWidth)); setVal("propOpacity", Math.round((s.opacity == null ? 1 : s.opacity) * 100));
      setVal("propFillOpacity", Math.round((s.fillOpacity == null ? 1 : s.fillOpacity) * 100)); setVal("propStrokeOpacity", Math.round((s.strokeOpacity == null ? 1 : s.strokeOpacity) * 100));
      setVal("propDash", s.strokeDasharray || ""); setVal("propLinecap", s.strokeLinecap || "butt"); setVal("propLinejoin", s.strokeLinejoin || "miter"); setVal("propFillRule", s.fillRule || "nonzero");
      // node panel
      var singlePath = shapes.length === 1 && shapes[0].type === "path";
      byId("nodePanel").hidden = !singlePath;
      if (singlePath) {
        byId("nodeControls").hidden = !nodeEditMode; byId("btnNodeEdit").setAttribute("aria-pressed", nodeEditMode ? "true" : "false"); byId("btnNodeEdit").textContent = nodeEditMode ? "Done editing nodes" : "Edit nodes";
        setDisabled("btnNodeDelete", !(nodeEditMode && selectedNode >= 0)); setChecked("propPathClosed", !!shapes[0].closed);
        // node type buttons reflect selected node
        var nd = (nodeEditMode && selectedNode >= 0) ? shapes[0].nodes[selectedNode] : null;
        byId("btnNodeCorner").setAttribute("aria-pressed", nd && nd.type === "corner" ? "true" : "false");
        byId("btnNodeSmooth").setAttribute("aria-pressed", nd && nd.type === "smooth" ? "true" : "false");
        byId("btnNodeSymmetric").setAttribute("aria-pressed", nd && nd.type === "symmetric" ? "true" : "false");
      }
    }
    // alignment disabled unless >=1 (uses union; with 1 it's no-op but harmless)
    // document
    setVal("docW", num(doc.width)); setVal("docH", num(doc.height));
    setVal("docBg", colorVal(doc.background || "#ffffff")); setChecked("docBgNone", !doc.background);
    byId("docSummary").textContent = doc.shapes.length + (doc.shapes.length === 1 ? " object" : " objects");
    byId("statusDoc").textContent = num(doc.width) + " × " + num(doc.height);
  }
  function round2(v) { return Math.round(v * 100) / 100; }
  function colorVal(c) { if (!c || c === "none") return "#000000"; if (/^#[0-9a-fA-F]{3}$/.test(c)) { return "#" + c[1] + c[1] + c[2] + c[2] + c[3] + c[3]; } if (/^#[0-9a-fA-F]{6}$/.test(c)) return c; return "#000000"; }

  /* ------------------------------ layers ------------------------------- */
  function renderLayers() {
    var list = byId("layerList"); list.innerHTML = "";
    byId("layersEmpty").hidden = doc.shapes.length > 0;
    // top-level, drawn last = on top. show reversed (topmost first)
    var shapes = doc.shapes.slice().reverse();
    shapes.forEach(function (s) { list.appendChild(layerItem(s, 0)); });
  }
  function layerItem(s, depth) {
    var li = document.createElement("li");
    li.className = "layer-item" + (selection.indexOf(s.id) >= 0 ? " selected" : "");
    li.dataset.id = s.id;
    li.setAttribute("role", "button"); li.tabIndex = 0;
    var pad = document.createElement("span"); pad.style.width = (depth * 12) + "px"; pad.style.flex = "none";
    var icon = el("svg", { viewBox: "0 0 24 24", width: "14", height: "14", class: "layer-icon", "aria-hidden": "true" });
    icon.innerHTML = layerIcon(s.type);
    var name = document.createElement("span"); name.className = "layer-name"; name.textContent = s.name || s.type;
    var type = document.createElement("span"); type.className = "layer-type"; type.textContent = s.type;
    li.appendChild(pad); li.appendChild(icon); li.appendChild(name); li.appendChild(type);
    function act(e) { e.stopPropagation(); selectOnly(s.id); render(); }
    li.addEventListener("click", act);
    li.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(e); } });
    return li;
  }
  function layerIcon(t) {
    switch (t) {
      case "rect": return '<rect x="4" y="5" width="16" height="14" fill="none" stroke="currentColor" stroke-width="2"/>';
      case "ellipse": return '<ellipse cx="12" cy="12" rx="8" ry="6" fill="none" stroke="currentColor" stroke-width="2"/>';
      case "line": return '<line x1="4" y1="18" x2="20" y2="6" stroke="currentColor" stroke-width="2"/>';
      case "polygon": return '<polygon points="12,4 20,19 4,19" fill="none" stroke="currentColor" stroke-width="2"/>';
      case "path": return '<path d="M4 18 C 8 4, 16 20, 20 6" fill="none" stroke="currentColor" stroke-width="2"/>';
      case "group": return '<rect x="4" y="4" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"/><rect x="10" y="10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"/>';
      default: return '<circle cx="12" cy="12" r="6" fill="currentColor"/>';
    }
  }

  /* ------------------------------ status ------------------------------- */
  function renderStatus() {
    var n = selection.length;
    byId("statusSel").textContent = n === 0 ? "No selection" : (n + " selected");
    byId("statusTool").textContent = currentToolName();
  }
  function updateUndoButtons() { byId("btnUndo").disabled = !history.undo.length; byId("btnRedo").disabled = !history.redo.length; }
  var TOOLS = { select: "Select", rect: "Rectangle", ellipse: "Ellipse", line: "Line", polygon: "Polygon", pen: "Pen" };
  function currentToolName() { return TOOLS[tool] || "Select"; }

  /* --------------------------- notifications --------------------------- */
  var toastTimer = null;
  function notify(msg, type) {
    var t = byId("toast"); t.textContent = msg; t.className = "toast show" + (type ? " " + type : "");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.className = "toast"; }, 2600);
  }

  /* ------------------------------ selection ---------------------------- */
  function selectOnly(id) { selection = [id]; }
  function clearSelection() { selection = []; }
  function toggleSelect(id) { var i = selection.indexOf(id); if (i >= 0) selection.splice(i, 1); else selection.push(id); }
  function isSelected(id) { return selection.indexOf(id) >= 0; }

  /* ------------------------------ autosave ----------------------------- */
  var autosaveTimer = null;
  function scheduleAutosave() { clearTimeout(autosaveTimer); autosaveTimer = setTimeout(saveLocal, 400); }
  function saveLocal() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(doc)); } catch (e) {} }
  function loadLocal() { try { var raw = localStorage.getItem(STORAGE_KEY); if (!raw) return null; var d = JSON.parse(raw); return validDoc(d) ? d : null; } catch (e) { return null; } }
  function validDoc(d) { return d && typeof d === "object" && Array.isArray(d.shapes) && typeof d.width === "number" && typeof d.height === "number"; }

  /* ------------------------------ export SVG --------------------------- */
  function shapeToSVG(s, indent) {
    indent = indent || "";
    var attrs = "";
    attrs += ' transform="' + M.toString(s.matrix) + '"';
    function style() {
      var a = "";
      a += ' fill="' + (s.fillNone ? "none" : esc(s.fill || "none")) + '"';
      a += ' stroke="' + (s.strokeNone ? "none" : esc(s.stroke || "none")) + '"';
      a += ' stroke-width="' + num(s.strokeWidth) + '"';
      a += ' opacity="' + num(s.opacity, 1) + '"';
      a += ' fill-opacity="' + num(s.fillOpacity, 1) + '" stroke-opacity="' + num(s.strokeOpacity, 1) + '"';
      if (s.strokeDasharray) a += ' stroke-dasharray="' + esc(s.strokeDasharray) + '"';
      a += ' stroke-linecap="' + esc(s.strokeLinecap || "butt") + '" stroke-linejoin="' + esc(s.strokeLinejoin || "miter") + '"';
      a += ' fill-rule="' + esc(s.fillRule || "nonzero") + '"';
      return a;
    }
    var inner = "";
    if (s.type === "group") {
      inner = (s.children || []).map(function (c) { return shapeToSVG(c, indent + "  "); }).join("\n");
      return indent + '<g opacity="' + num(s.opacity, 1) + '"' + attrs + '>' + (s.name ? "<title>" + esc(s.name) + "</title>" : "") + "\n" + inner + "\n" + indent + "</g>";
    }
    var title = s.name ? "<title>" + esc(s.name) + "</title>" : "";
    var open, close = "</" + tagFor(s.type) + ">";
    if (s.type === "rect") { open = '<rect x="' + num(s.x) + '" y="' + num(s.y) + '" width="' + num(Math.abs(s.width)) + '" height="' + num(Math.abs(s.height)) + '"' + (s.rx ? ' rx="' + num(s.rx) + '"' : "") + (s.ry ? ' ry="' + num(s.ry || s.rx) + '"' : ""); }
    else if (s.type === "ellipse") { open = '<ellipse cx="' + num(s.cx) + '" cy="' + num(s.cy) + '" rx="' + num(s.rx) + '" ry="' + num(s.ry) + '"'; }
    else if (s.type === "line") { open = '<line x1="' + num(s.x1) + '" y1="' + num(s.y1) + '" x2="' + num(s.x2) + '" y2="' + num(s.y2) + '"'; }
    else if (s.type === "polygon") { open = '<polygon points="' + (s.points || []).map(function (p) { return num(p[0]) + "," + num(p[1]); }).join(" ") + '"'; }
    else if (s.type === "path") { open = '<path d="' + esc(pathDFromNodes(s.nodes, s.closed)) + '"'; }
    else { open = '<g'; close = "</g>"; }
    return indent + open + attrs + style() + ">" + title + close;
  }
  function tagFor(t) { return t === "rect" ? "rect" : t === "ellipse" ? "ellipse" : t === "line" ? "line" : t === "polygon" ? "polygon" : t === "path" ? "path" : "g"; }

  function exportSVGString() {
    var W = num(doc.width, 800), H = num(doc.height, 600);
    var out = '<?xml version="1.0" encoding="UTF-8"?>\n';
    out += '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" version="1.1">\n';
    if (doc.background) out += '  <rect x="0" y="0" width="' + W + '" height="' + H + '" fill="' + esc(doc.background) + '"/>\n';
    out += doc.shapes.map(function (s) { return shapeToSVG(s, "  "); }).join("\n");
    out += "\n</svg>\n";
    return out;
  }

  function download(filename, data, mime) {
    var blob = (data instanceof Blob) ? data : new Blob([data], { type: mime || "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 0);
  }

  function exportPNG() {
    var svgStr = exportSVGString();
    var scale = 2, W = num(doc.width, 800) * scale, H = num(doc.height, 600) * scale;
    var img = new Image();
    var blob = new Blob([svgStr], { type: "image/svg+xml;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    img.onload = function () {
      try {
        var canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
        var ctx = canvas.getContext("2d"); ctx.drawImage(img, 0, 0, W, H);
        canvas.toBlob(function (b) { if (b) { download("artwork.png", b, "image/png"); notify("PNG exported", "success"); } else notify("PNG export failed", "error"); URL.revokeObjectURL(url); });
      } catch (e) { notify("PNG export failed: " + e.message, "error"); URL.revokeObjectURL(url); }
    };
    img.onerror = function () { notify("PNG export failed to render", "error"); URL.revokeObjectURL(url); };
    img.src = url;
  }

  /* ------------------------------ import SVG --------------------------- */
  function importSVGText(text) {
    var parser = new DOMParser();
    var d;
    try { d = parser.parseFromString(text, "image/svg+xml"); } catch (e) { notify("Invalid SVG file", "error"); return false; }
    if (!d || !d.documentElement) { notify("Invalid SVG file", "error"); return false; }
    if (d.getElementsByTagName("parsererror").length) { notify("Could not parse SVG — file may be malformed", "error"); return false; }
    var root = d.documentElement;
    if (root.nodeName.toLowerCase() !== "svg") { notify("Not an SVG document", "error"); return false; }
    var shapes = [];
    var inherited = defStyle(); inherited.fill = "#000000"; inherited.stroke = "none"; inherited.strokeWidth = 1; inherited.fillNone = false; inherited.strokeNone = true;
    // document size
    var w = parseLen(root.getAttribute("width")) || parseLen(root.getAttribute("viewBox") && root.getAttribute("viewBox").split(/[ ,]+/)[2]) || null;
    var h = parseLen(root.getAttribute("height")) || parseLen(root.getAttribute("viewBox") && root.getAttribute("viewBox").split(/[ ,]+/)[3]) || null;
    // viewBox offset
    var vb = (root.getAttribute("viewBox") || "").split(/[ ,]+/).map(Number);
    var vbX = vb.length >= 4 && isFinite(vb[0]) ? vb[0] : 0, vbY = vb.length >= 4 && isFinite(vb[1]) ? vb[1] : 0;
    var rootM = M.mul(M.translate(-vbX, -vbY), parseTransform(root.getAttribute("transform")));
    try { for (var ci = 0; ci < root.childNodes.length; ci++) walkImport(root.childNodes[ci], inherited, rootM, shapes); } catch (e) { notify("Error reading SVG content", "error"); return false; }
    if (!shapes.length) { notify("No supported shapes found in SVG", "error"); return false; }
    checkpoint();
    if (w && h) { doc.width = Math.round(w); doc.height = Math.round(h); }
    doc.shapes = shapes; selection = []; nodeEditMode = false; render(); scheduleAutosave();
    notify("Imported " + shapes.length + (shapes.length === 1 ? " object" : " objects"), "success");
    return true;
  }
  function parseLen(v) { if (v == null) return null; var m = String(v).match(/[-+]?(?:\d*\.\d+|\d+\.?)/); return m ? parseFloat(m[0]) : null; }
  function walkImport(node, inherited, parentM, out) {
    if (node.nodeType !== 1) return;
    var tag = node.nodeName.toLowerCase();
    if (tag === "defs" || tag === "title" || tag === "desc" || tag === "metadata" || tag === "style" || tag === "script" || tag === "sodipodi:namedview") return;
    var style = readStyle(node, inherited);
    var localM = parseTransform(node.getAttribute("transform"));
    var m = M.mul(parentM, localM);
    if (tag === "g" || tag === "svg" || tag === "a") {
      var grp = mkGroup([]); grp.matrix = m; applyImportedStyle(grp, style); grp.name = node.getAttribute("id") || "Group";
      var kids = []; for (var i = 0; i < node.childNodes.length; i++) walkImport(node.childNodes[i], style, M.identity(), kids);
      // flatten group transform: children matrix relative to group; we set group matrix=m and child local matrices
      // kids were built with parentM=identity relative to this group
      grp.children = kids;
      if (kids.length) { if (kids.length === 1 && tag !== "svg") { /* keep group anyway */ } out.push(grp); }
      return;
    }
    var shape = elementToShape(node, tag, style, m);
    if (shape) out.push(shape);
  }
  function readStyle(node, inherited) {
    var s = {}; for (var k in inherited) s[k] = inherited[k];
    var attrs = ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "fill-rule"];
    attrs.forEach(function (a) { var v = node.getAttribute(a); if (v != null && v !== "") applyAttr(s, a, v); });
    var styleAttr = node.getAttribute("style");
    if (styleAttr) styleAttr.split(";").forEach(function (decl) { var idx = decl.indexOf(":"); if (idx < 0) return; var key = decl.slice(0, idx).trim(), val = decl.slice(idx + 1).trim(); if (key) applyAttr(s, key, val); });
    return s;
  }
  function applyAttr(s, key, val) {
    switch (key) {
      case "fill": if (val === "none") { s.fillNone = true; s.fill = "none"; } else { s.fillNone = false; s.fill = val; } break;
      case "stroke": if (val === "none") { s.strokeNone = true; s.stroke = "none"; } else { s.strokeNone = false; s.stroke = val; } break;
      case "stroke-width": s.strokeWidth = parseLen(val) || 0; break;
      case "opacity": s.opacity = clamp(parseFloat(val) || 0, 0, 1); break;
      case "fill-opacity": s.fillOpacity = clamp(parseFloat(val) || 0, 0, 1); break;
      case "stroke-opacity": s.strokeOpacity = clamp(parseFloat(val) || 0, 0, 1); break;
      case "stroke-dasharray": s.strokeDasharray = val === "none" ? "" : val; break;
      case "stroke-linecap": s.strokeLinecap = val; break;
      case "stroke-linejoin": s.strokeLinejoin = val; break;
      case "fill-rule": s.fillRule = val; break;
    }
  }
  function applyImportedStyle(sh, s) {
    sh.fill = s.fill; sh.stroke = s.stroke; sh.strokeWidth = s.strokeWidth; sh.opacity = s.opacity;
    sh.fillOpacity = s.fillOpacity; sh.strokeOpacity = s.strokeOpacity; sh.strokeDasharray = s.strokeDasharray;
    sh.strokeLinecap = s.strokeLinecap; sh.strokeLinejoin = s.strokeLinejoin; sh.fillRule = s.fillRule; sh.fillNone = s.fillNone; sh.strokeNone = s.strokeNone;
  }
  function elementToShape(node, tag, style, m) {
    var sh = null;
    if (tag === "rect") { sh = mkRect(parseLen(node.getAttribute("x")) || 0, parseLen(node.getAttribute("y")) || 0, parseLen(node.getAttribute("width")) || 0, parseLen(node.getAttribute("height")) || 0); sh.rx = parseLen(node.getAttribute("rx")) || 0; sh.ry = parseLen(node.getAttribute("ry")) || sh.rx; }
    else if (tag === "circle") { var r = parseLen(node.getAttribute("r")) || 0; sh = mkEllipse(parseLen(node.getAttribute("cx")) || 0, parseLen(node.getAttribute("cy")) || 0, r, r); sh.name = "Circle"; }
    else if (tag === "ellipse") { sh = mkEllipse(parseLen(node.getAttribute("cx")) || 0, parseLen(node.getAttribute("cy")) || 0, parseLen(node.getAttribute("rx")) || 0, parseLen(node.getAttribute("ry")) || 0); }
    else if (tag === "line") { sh = mkLine(parseLen(node.getAttribute("x1")) || 0, parseLen(node.getAttribute("y1")) || 0, parseLen(node.getAttribute("x2")) || 0, parseLen(node.getAttribute("y2")) || 0); }
    else if (tag === "polygon" || tag === "polyline") { var pts = parsePoints(node.getAttribute("points")); sh = mkPolygon(pts); sh.name = tag === "polygon" ? "Polygon" : "Polyline"; if (tag === "polyline") { /* render as open path to preserve */ sh = mkPath(pts.map(function (p) { return node(p[0], p[1]); }), false); sh.fillNone = style.fillNone; } }
    else if (tag === "path") { var subs = parsePathD(node.getAttribute("d") || ""); if (subs.length === 1) { sh = mkPath(subs[0].nodes, subs[0].closed); } else if (subs.length > 1) { sh = mkGroup(subs.map(function (sp) { var p = mkPath(sp.nodes, sp.closed); applyImportedStyle(p, style); return p; })); } }
    if (!sh) return null;
    sh.matrix = m; applyImportedStyle(sh, style); sh.name = node.getAttribute("id") || sh.name;
    return sh;
  }
  function parsePoints(str) { if (!str) return []; var nums = str.split(/[\s,]+/).map(Number).filter(function (v) { return isFinite(v); }); var pts = []; for (var i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]); return pts; }

  /* ------------------------- transform attribute parsing --------------- */
  function parseTransform(str) {
    if (!str) return M.identity();
    var m = M.identity(); var re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g, match;
    while ((match = re.exec(str)) !== null) {
      var name = match[1], args = match[2].split(/[\s,]+/).map(Number).filter(function (v) { return isFinite(v); });
      var t = M.identity();
      if (name === "matrix" && args.length >= 6) t = { a: args[0], b: args[1], c: args[2], d: args[3], e: args[4], f: args[5] };
      else if (name === "translate") t = M.translate(args[0] || 0, args[1] || 0);
      else if (name === "scale") t = M.scale(args[0] == null ? 1 : args[0], args.length >= 2 ? args[1] : (args[0] == null ? 1 : args[0]));
      else if (name === "rotate") { var ang = (args[0] || 0) * Math.PI / 180; if (args.length >= 3) { var cx = args[1], cy = args[2]; t = M.mul(M.translate(cx, cy), M.mul(M.rotate(ang), M.translate(-cx, -cy))); } else t = M.rotate(ang); }
      else if (name === "skewX") t = { a: 1, b: 0, c: Math.tan((args[0] || 0) * Math.PI / 180), d: 1, e: 0, f: 0 };
      else if (name === "skewY") t = { a: 1, b: Math.tan((args[0] || 0) * Math.PI / 180), c: 0, d: 1, e: 0, f: 0 };
      m = M.mul(m, t);
    }
    return m;
  }

  /* ============================== TOOLS ================================ */
  var tool = "select";
  var drag = null;
  var activePointers = new Map();
  var pinch = null;
  var spaceDown = false;
  var clipboard = [];

  function setTool(t) {
    tool = t; cancelTransient();
    document.querySelectorAll(".tool").forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.tool === t ? "true" : "false"); });
    stageEl().classList.remove("panning", "moving");
    renderStatus(); renderOverlay();
  }
  function cancelTransient() { penState = null; polyState = null; if (drag && drag.mode === "create") { drag = null; } }

  /* ------------------------------- pen --------------------------------- */
  function penAddPoint(w, dragging) {
    if (!penState) penState = { nodes: [], cursor: null, closed: false };
    var nd = node(w.x, w.y); penState.nodes.push(nd); return nd;
  }
  function finishPen(closed) {
    if (!penState) return;
    var ns = penState.nodes; penState = null;
    if (ns.length >= 2) {
      // drop a final duplicate
      var first = ns[0], last = ns[ns.length - 1];
      if (eq(first.x, last.x) && eq(first.y, last.y) && ns.length > 2) ns.pop();
      var sh = mkPath(ns, !!closed); sh.fillNone = !closed; if (!closed) sh.fillNone = true; sh.fill = closed ? currentFill : "none"; sh.stroke = currentStroke; sh.strokeWidth = currentStrokeWidth;
      commit(function () { doc.shapes.push(sh); selection = [sh.id]; });
      setTool("select");
    } else { renderOverlay(); }
  }
  function cancelPen() { penState = null; renderOverlay(); }

  /* ----------------------------- polygon ------------------------------- */
  function polyAddPoint(w) { if (!polyState) polyState = { points: [], cursor: null }; polyState.points.push([w.x, w.y]); }
  function finishPolygon() {
    if (!polyState) return; var pts = polyState.points; polyState = null;
    if (pts.length >= 3) { var sh = mkPolygon(pts); sh.fill = currentFill; sh.stroke = currentStroke; sh.strokeWidth = currentStrokeWidth; commit(function () { doc.shapes.push(sh); selection = [sh.id]; }); setTool("select"); }
    else renderOverlay();
  }
  function cancelPolygon() { polyState = null; renderOverlay(); }

  /* ------------------------- current style ----------------------------- */
  var currentFill = "#4f8cff", currentStroke = "#1a1c22", currentStrokeWidth = 1.5;

  /* ------------------------- pointer handling -------------------------- */
  function onPointerDown(e) {
    var stage = stageEl();
    // ignore secondary buttons for drawing, but allow middle-drag pan
    if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { stage.setPointerCapture(e.pointerId); } catch (err) {}

    // pinch (two touches)
    if (activePointers.size >= 2) { startPinch(); return; }

    var w = eventWorld(e);

    // pan: space / middle button
    if (spaceDown || e.button === 1) { drag = { mode: "pan", startX: e.clientX, startY: e.clientY, panX: view.panX, panY: view.panY }; stage.classList.add("panning"); return; }

    var target = e.target;

    // ---- node editing overlay interactions ----
    if (nodeEditMode && tool === "select") {
      var shapes1 = selectedShapes();
      if (shapes1.length === 1 && shapes1[0].type === "path") {
        var s1 = shapes1[0];
        if (target.classList && target.classList.contains("node-insert")) { insertNodeAtSegment(s1, parseInt(target.dataset.seg, 10)); return; }
        if (target.classList && target.classList.contains("node-anchor")) { selectedNode = parseInt(target.dataset.node, 10); beginNodeDrag(s1, "anchor", selectedNode, w); return; }
        if (target.classList && target.classList.contains("node-handle")) { beginNodeDrag(s1, target.dataset.which, parseInt(target.dataset.node, 10), w); return; }
      }
    }

    // ---- resize / rotate handles (only in select tool) ----
    if (tool === "select" && target.classList && target.classList.contains("handle")) {
      var h = target.dataset.handle;
      if (h === "rotate") { beginRotate(w); return; }
      if (h === "p1" || h === "p2") { beginLineEndpoint(h, w); return; }
      beginResize(h, w); return;
    }

    // ---- pen tool ----
    if (tool === "pen") { penToolDown(w); return; }

    // ---- polygon tool ----
    if (tool === "polygon") {
      // click near first point closes
      if (polyState && polyState.points.length >= 3) { var fp = polyState.points[0]; var scr = worldToScreen({ x: fp[0], y: fp[1] }); var cur = { x: e.clientX - stageEl().getBoundingClientRect().left, y: e.clientY - stageEl().getBoundingClientRect().top }; if (Math.hypot(scr.x - cur.x, scr.y - cur.y) < 10) { finishPolygon(); return; } }
      polyAddPoint(w); renderOverlay(); return;
    }

    // ---- creation tools ----
    if (tool === "rect" || tool === "ellipse" || tool === "line") { beginCreate(tool, w); return; }

    // ---- select tool ----
    if (tool === "select") {
      var shapeEl = target.closest ? target.closest(".shp") : null;
      // don't treat document background as a shape
      if (shapeEl && shapeEl.classList.contains("doc-bg")) shapeEl = null;
      if (shapeEl) {
        var id = shapeEl.getAttribute("data-id"); var shape = findById(id);
        if (e.shiftKey) { toggleSelect(id); }
        else if (!isSelected(id)) { selectOnly(id); }
        // begin move (for all currently selected)
        beginMove(w);
        render();
        return;
      }
      // empty area: marquee
      if (!e.shiftKey) clearSelection();
      drag = { mode: "marquee", startWorld: w, curWorld: w, baseSel: selection.slice(), additive: e.shiftKey };
      render();
    }
  }

  function onPointerMove(e) {
    var stage = stageEl();
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // status coordinates always
    var w = eventWorld(e);
    byId("statusPos").textContent = "x " + round2(w.x) + ", y " + round2(w.y);

    if (pinch && activePointers.size >= 2) { updatePinch(); return; }
    if (!drag) { if (tool === "polygon" && polyState) { polyState.cursor = w; renderOverlay(); } if (tool === "pen" && penState) { penState.cursor = w; renderOverlay(); } return; }

    switch (drag.mode) {
      case "pan":
        view.panX = drag.panX + (e.clientX - drag.startX); view.panY = drag.panY + (e.clientY - drag.startY); applyView(); renderOverlay(); break;
      case "move":
        applyMove(w); break;
      case "resize":
        applyResize(w, e.shiftKey); break;
      case "rotate":
        applyRotate(w, e.shiftKey); break;
      case "lineEndpoint":
        applyLineEndpoint(w, e.shiftKey); break;
      case "create":
        updateCreate(w, e.shiftKey); break;
      case "marquee":
        drag.curWorld = w; renderOverlay(); break;
      case "node":
        applyNodeDrag(w, e.shiftKey); break;
      case "penHandle":
        applyPenHandle(w, e.shiftKey); break;
    }
  }

  function onPointerUp(e) {
    var stage = stageEl();
    activePointers.delete(e.pointerId);
    try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
    if (pinch && activePointers.size < 2) { pinch = null; }
    if (!drag) return;
    var mode = drag.mode;
    if (mode === "marquee") { finishMarquee(e); }
    else if (mode === "create") { finishCreate(); }
    stage.classList.remove("panning", "moving");
    drag = null; render(); scheduleAutosave();
  }
  function onPointerCancel(e) { activePointers.delete(e.pointerId); if (pinch) pinch = null; drag = null; stageEl().classList.remove("panning", "moving"); render(); }

  /* ------------------------------ pinch -------------------------------- */
  function startPinch() {
    drag = null;
    var pts = Array.from(activePointers.values()); if (pts.length < 2) return;
    var a = pts[0], b = pts[1]; var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    pinch = { startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1, startZoom: view.zoom, midX: midX, midY: midY, startPanX: view.panX, startPanY: view.panY, worldMid: clientToWorld(midX, midY) };
  }
  function updatePinch() {
    var pts = Array.from(activePointers.values()); if (pts.length < 2) return;
    var a = pts[0], b = pts[1]; var dist = Math.hypot(a.x - b.x, a.y - b.y) || 1; var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    var stage = stageEl(); var r = stage.getBoundingClientRect();
    var z = clamp(pinch.startZoom * (dist / pinch.startDist), MIN_ZOOM, MAX_ZOOM);
    // keep world mid under finger mid
    var sx = midX - r.left, sy = midY - r.top;
    view.zoom = z; view.panX = sx - z * pinch.worldMid.x; view.panY = sy - z * pinch.worldMid.y;
    applyView(); renderOverlay();
  }

  /* ------------------------------ move --------------------------------- */
  function beginMove(w) {
    var starts = selectedShapes().map(function (s) { return { id: s.id, matrix: M.copy(s.matrix) }; });
    if (!starts.length) return;
    checkpoint();
    drag = { mode: "move", startWorld: w, starts: starts };
    stageEl().classList.add("moving");
  }
  function applyMove(w) {
    var dx = w.x - drag.startWorld.x, dy = w.y - drag.startWorld.y, W = M.translate(dx, dy);
    drag.starts.forEach(function (st) { var s = findById(st.id); if (s) { s.matrix = M.copy(st.matrix); worldTransformShape(s, W); } });
    render();
  }

  /* ------------------------------ resize ------------------------------- */
  var MOVE_X = { nw: 1, w: 1, sw: 1 }, MOVE_Y = { nw: 1, n: 1, ne: 1 };
  // which handles move which edges:
  // nw moves x0,y0 ; ne moves x1,y0 ; se moves x1,y1 ; sw moves x0,y1 ; n moves y0 ; s moves y1 ; e moves x1 ; w moves x0
  function edgesFor(h) {
    return {
      movesX0: h === "nw" || h === "w" || h === "sw",
      movesX1: h === "ne" || h === "e" || h === "se",
      movesY0: h === "nw" || h === "n" || h === "ne",
      movesY1: h === "sw" || h === "s" || h === "se"
    };
  }
  function anchorForHandle(h, b) {
    // opposite corner/edge anchor in local space
    var ax = (h === "nw" || h === "w" || h === "sw") ? b.x1 : (h === "ne" || h === "e" || h === "se") ? b.x0 : (b.x0 + b.x1) / 2;
    var ay = (h === "nw" || h === "n" || h === "ne") ? b.y1 : (h === "sw" || h === "s" || h === "se") ? b.y0 : (b.y0 + b.y1) / 2;
    return { x: ax, y: ay };
  }
  function startLocalForHandle(h, b) {
    var x = (h === "nw" || h === "w" || h === "sw") ? b.x0 : (h === "ne" || h === "e" || h === "se") ? b.x1 : (b.x0 + b.x1) / 2;
    var y = (h === "nw" || h === "n" || h === "ne") ? b.y0 : (h === "sw" || h === "s" || h === "se") ? b.y1 : (b.y0 + b.y1) / 2;
    return { x: x, y: y };
  }
  function beginResize(h, w) {
    var shapes = selectedShapes(); if (!shapes.length) return;
    checkpoint();
    if (shapes.length === 1) {
      var s = shapes[0], b = localBBoxOf(s), wm = worldMatrixOf(s);
      drag = { mode: "resize", single: true, id: s.id, handle: h, bbox: b, anchorLocal: anchorForHandle(h, b), startLocal: startLocalForHandle(h, b), startMatrix: M.copy(s.matrix), worldToLocalInv: M.invert(wm), edges: edgesFor(h) };
    } else {
      var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); });
      var anchorWorld = anchorForHandle(h, acc), startHandleWorld = startLocalForHandle(h, acc);
      var starts = shapes.map(function (sh) { return { id: sh.id, matrix: M.copy(sh.matrix) }; });
      drag = { mode: "resize", single: false, handle: h, acc: acc, anchorWorld: anchorWorld, startHandleWorld: startHandleWorld, starts: starts, edges: edgesFor(h) };
    }
  }
  function applyResize(w, shift) {
    var ed = drag.edges, sx = 1, sy = 1;
    if (drag.single) {
      var inv = drag.worldToLocalInv; var p = inv ? M.apply(inv, w.x, w.y) : w;
      var a = drag.anchorLocal, hs = drag.startLocal;
      var moveX = ed.movesX0 || ed.movesX1, moveY = ed.movesY0 || ed.movesY1;
      if (moveX) { var dxDen = hs.x - a.x; sx = Math.abs(dxDen) > 1e-9 ? (p.x - a.x) / dxDen : 1; }
      if (moveY) { var dyDen = hs.y - a.y; sy = Math.abs(dyDen) > 1e-9 ? (p.y - a.y) / dyDen : 1; }
      if (shift && moveX && moveY) { var m = Math.max(Math.abs(sx), Math.abs(sy)); sx = sx < 0 ? -m : m; sy = sy < 0 ? -m : m; }
      var s = findById(drag.id); if (s) s.matrix = M.scaleAboutLocal(drag.startMatrix, a, sx, sy);
    } else {
      var aW = drag.anchorWorld, hsW = drag.startHandleWorld;
      var moveX2 = ed.movesX0 || ed.movesX1, moveY2 = ed.movesY0 || ed.movesY1;
      if (moveX2) { var dxD = hsW.x - aW.x; sx = Math.abs(dxD) > 1e-9 ? (w.x - aW.x) / dxD : 1; }
      if (moveY2) { var dyD = hsW.y - aW.y; sy = Math.abs(dyD) > 1e-9 ? (w.y - aW.y) / dyD : 1; }
      if (shift && moveX2 && moveY2) { var mm = Math.max(Math.abs(sx), Math.abs(sy)); sx = sx < 0 ? -mm : mm; sy = sy < 0 ? -mm : mm; }
      drag.starts.forEach(function (st) { var sh = findById(st.id); if (sh) sh.matrix = M.mul(M.mul(M.translate(aW.x, aW.y), M.mul(M.scale(sx, sy), M.translate(-aW.x, -aW.y))), st.matrix); });
    }
    render();
  }

  /* ------------------------------ rotate ------------------------------- */
  function beginRotate(w) {
    var shapes = selectedShapes(); if (!shapes.length) return;
    checkpoint();
    var center, starts;
    if (shapes.length === 1) { center = worldCenter(shapes[0]); }
    else { var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); }); center = { x: (acc.x0 + acc.x1) / 2, y: (acc.y0 + acc.y1) / 2 }; }
    starts = shapes.map(function (sh) { return { id: sh.id, matrix: M.copy(sh.matrix) }; });
    drag = { mode: "rotate", center: center, startAngle: Math.atan2(w.y - center.y, w.x - center.x), starts: starts };
  }
  function applyRotate(w, shift) {
    var ang = Math.atan2(w.y - drag.center.y, w.x - drag.center.x); var delta = ang - drag.startAngle;
    if (shift) { var step = 15 * Math.PI / 180; delta = Math.round(delta / step) * step; }
    var W = M.mul(M.translate(drag.center.x, drag.center.y), M.mul(M.rotate(delta), M.translate(-drag.center.x, -drag.center.y)));
    drag.starts.forEach(function (st) { var sh = findById(st.id); if (sh) { sh.matrix = M.copy(st.matrix); worldTransformShape(sh, W); } });
    render();
  }

  /* --------------------------- line endpoints -------------------------- */
  function beginLineEndpoint(which, w) {
    var shapes = selectedShapes(); if (shapes.length !== 1 || shapes[0].type !== "line") return;
    var s = shapes[0]; checkpoint();
    drag = { mode: "lineEndpoint", which: which, id: s.id, startWorld: w, start: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }, inv: M.invert(worldMatrixOf(s)) };
  }
  function applyLineEndpoint(w, shift) {
    var s = findById(drag.id); if (!s) return; var inv = drag.inv; var p = inv ? M.apply(inv, w.x, w.y) : w;
    if (drag.which === "p1") { s.x1 = p.x; s.y1 = p.y; } else { s.x2 = p.x; s.y2 = p.y; }
    if (shift) { // snap angle to 45°
      var ox = drag.which === "p1" ? s.x2 : s.x1, oy = drag.which === "p1" ? s.y2 : s.y1;
      var ang = Math.atan2((drag.which === "p1" ? s.y1 : s.y2) - oy, (drag.which === "p1" ? s.x1 : s.x2) - ox);
      var len = Math.hypot((drag.which === "p1" ? s.x1 : s.x2) - ox, (drag.which === "p1" ? s.y1 : s.y2) - oy); var snapped = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
      if (drag.which === "p1") { s.x1 = ox + len * Math.cos(snapped); s.y1 = oy + len * Math.sin(snapped); } else { s.x2 = ox + len * Math.cos(snapped); s.y2 = oy + len * Math.sin(snapped); }
    }
    render();
  }

  /* ------------------------------ create ------------------------------- */
  function beginCreate(kind, w) {
    checkpoint();
    var sh;
    if (kind === "rect") sh = mkRect(w.x, w.y, 0, 0);
    else if (kind === "ellipse") sh = mkEllipse(w.x, w.y, 0, 0);
    else sh = mkLine(w.x, w.y, w.x, w.y);
    sh.fill = currentFill; sh.stroke = currentStroke; sh.strokeWidth = currentStrokeWidth;
    if (kind === "line") sh.fillNone = true;
    doc.shapes.push(sh); selection = [sh.id];
    drag = { mode: "create", kind: kind, id: sh.id, startWorld: w, shift: false };
    render();
  }
  function updateCreate(w, shift) {
    var s = findById(drag.id); if (!s) return; var a = drag.startWorld;
    if (drag.kind === "rect") {
      var dx = w.x - a.x, dy = w.y - a.y;
      if (shift) { var m = Math.max(Math.abs(dx), Math.abs(dy)); dx = dx < 0 ? -m : m; dy = dy < 0 ? -m : m; }
      s.x = Math.min(a.x, a.x + dx); s.y = Math.min(a.y, a.y + dy); s.width = Math.abs(dx); s.height = Math.abs(dy);
    } else if (drag.kind === "ellipse") {
      var dx2 = w.x - a.x, dy2 = w.y - a.y;
      if (shift) { var m2 = Math.max(Math.abs(dx2), Math.abs(dy2)); dx2 = dx2 < 0 ? -m2 : m2; dy2 = dy2 < 0 ? -m2 : m2; }
      s.cx = a.x + dx2 / 2; s.cy = a.y + dy2 / 2; s.rx = Math.abs(dx2) / 2; s.ry = Math.abs(dy2) / 2;
    } else { // line
      var x2 = w.x, y2 = w.y;
      if (shift) { var ang = Math.atan2(y2 - a.y, x2 - a.x); var len = Math.hypot(x2 - a.x, y2 - a.y); var sn = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4); x2 = a.x + len * Math.cos(sn); y2 = a.y + len * Math.sin(sn); }
      s.x1 = a.x; s.y1 = a.y; s.x2 = x2; s.y2 = y2;
    }
    render();
  }
  function finishCreate() {
    var s = findById(drag.id); if (!s) return;
    var tiny = false;
    if (drag.kind === "rect") tiny = s.width < 2 && s.height < 2;
    else if (drag.kind === "ellipse") tiny = s.rx < 1 && s.ry < 1;
    else tiny = Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 2;
    if (tiny) {
      // click without drag -> default size
      if (drag.kind === "rect") { s.width = 100; s.height = 100; s.x = drag.startWorld.x; s.y = drag.startWorld.y; }
      else if (drag.kind === "ellipse") { s.rx = 50; s.ry = 50; s.cx = drag.startWorld.x; s.cy = drag.startWorld.y; }
      else { s.x1 = drag.startWorld.x; s.y1 = drag.startWorld.y; s.x2 = drag.startWorld.x + 100; s.y2 = drag.startWorld.y; }
    }
  }

  /* ------------------------------ marquee ------------------------------ */
  function finishMarquee(e) {
    var w = eventWorld(e); drag.curWorld = w;
    var x0 = Math.min(drag.startWorld.x, w.x), y0 = Math.min(drag.startWorld.y, w.y), x1 = Math.max(drag.startWorld.x, w.x), y1 = Math.max(drag.startWorld.y, w.y);
    var base = drag.additive ? drag.baseSel : [];
    var hits = doc.shapes.filter(function (s) { var b = worldAABB(s); return b.x1 >= x0 && b.x0 <= x1 && b.y1 >= y0 && b.y0 <= y1; }).map(function (s) { return s.id; });
    selection = base.concat(hits.filter(function (id) { return base.indexOf(id) < 0; }));
  }

  /* ---------------------------- node editing --------------------------- */
  function beginNodeDrag(s, which, idx, w) {
    checkpoint();
    var nd = s.nodes[idx]; var inv = M.invert(worldMatrixOf(s)); var p = inv ? M.apply(inv, w.x, w.y) : w;
    drag = { mode: "node", id: s.id, which: which, idx: idx, inv: inv, startLocal: p, orig: clone(nd) };
  }
  function applyNodeDrag(w, shift) {
    var s = findById(drag.id); if (!s) return; var nd = s.nodes[drag.idx]; if (!nd) return; var inv = drag.inv; var p = inv ? M.apply(inv, w.x, w.y) : w;
    var dx = p.x - drag.startLocal.x, dy = p.y - drag.startLocal.y; var o = drag.orig;
    if (drag.which === "anchor") {
      nd.x = o.x + dx; nd.y = o.y + dy; nd.inX = o.inX + dx; nd.inY = o.inY + dy; nd.outX = o.outX + dx; nd.outY = o.outY + dy;
    } else if (drag.which === "in") {
      nd.inX = o.inX + dx; nd.inY = o.inY + dy;
      if (nd.type === "symmetric") { nd.outX = 2 * nd.x - nd.inX; nd.outY = 2 * nd.y - nd.inY; }
      else if (nd.type === "smooth") { var len = Math.hypot(o.outX - nd.x, o.outY - nd.y); var ang = Math.atan2(nd.y - nd.inY, nd.x - nd.inX); nd.outX = nd.x + len * Math.cos(ang); nd.outY = nd.y + len * Math.sin(ang); }
    } else if (drag.which === "out") {
      nd.outX = o.outX + dx; nd.outY = o.outY + dy;
      if (nd.type === "symmetric") { nd.inX = 2 * nd.x - nd.outX; nd.inY = 2 * nd.y - nd.outY; }
      else if (nd.type === "smooth") { var len2 = Math.hypot(o.inX - nd.x, o.inY - nd.y); var ang2 = Math.atan2(nd.y - nd.outY, nd.x - nd.outX); nd.inX = nd.x + len2 * Math.cos(ang2); nd.inY = nd.y + len2 * Math.sin(ang2); }
    }
    render();
  }
  function insertNodeAtSegment(s, segIndex) {
    checkpoint();
    var nodes = s.nodes, n = nodes.length; var a = nodes[segIndex], b = nodes[(segIndex + 1) % n];
    var newNode;
    if (segIsLine(a, b)) { newNode = node((a.x + b.x) / 2, (a.y + b.y) / 2); }
    else {
      var p0 = { x: a.x, y: a.y }, p1 = { x: a.outX, y: a.outY }, p2 = { x: b.inX, y: b.inY }, p3 = { x: b.x, y: b.y };
      var sp = splitCubic(p0, p1, p2, p3, 0.5);
      a.outX = sp.left[1].x; a.outY = sp.left[1].y;
      b.inX = sp.right[2].x; b.inY = sp.right[2].y;
      newNode = node(sp.left[3].x, sp.left[3].y); newNode.inX = sp.left[2].x; newNode.inY = sp.left[2].y; newNode.outX = sp.right[1].x; newNode.outY = sp.right[1].y; newNode.type = "smooth";
    }
    nodes.splice(segIndex + 1, 0, newNode); selectedNode = segIndex + 1; render();
  }
  function deleteSelectedNode() {
    var shapes = selectedShapes(); if (shapes.length !== 1 || shapes[0].type !== "path") return; var s = shapes[0];
    if (selectedNode < 0 || !s.nodes[selectedNode]) return; if (s.nodes.length <= 1) return;
    checkpoint(); s.nodes.splice(selectedNode, 1); selectedNode = Math.min(selectedNode, s.nodes.length - 1); render();
  }
  function setNodeType(type) {
    var shapes = selectedShapes(); if (shapes.length !== 1 || shapes[0].type !== "path") return; var s = shapes[0]; if (selectedNode < 0) return; var nd = s.nodes[selectedNode]; if (!nd) return;
    checkpoint(); nd.type = type;
    if (type === "corner") { /* leave handles as-is */ }
    else if (type === "symmetric") { var dx = nd.inX - nd.x, dy = nd.inY - nd.y; nd.outX = nd.x - dx; nd.outY = nd.y - dy; }
    else if (type === "smooth") { var lenIn = Math.hypot(nd.inX - nd.x, nd.inY - nd.y), lenOut = Math.hypot(nd.outX - nd.x, nd.outY - nd.y); var ang = Math.atan2(nd.outY - nd.y, nd.outX - nd.x); if (lenOut < 1e-6) ang = Math.atan2(nd.y - nd.inY, nd.x - nd.inX); nd.outX = nd.x + lenOut * Math.cos(ang); nd.outY = nd.y + lenOut * Math.sin(ang); nd.inX = nd.x - lenIn * Math.cos(ang); nd.inY = nd.y - lenIn * Math.sin(ang); }
    render();
  }

  /* ------------------------------ pen tool ----------------------------- */
  function penToolDown(w) {
    if (!penState) penState = { nodes: [], cursor: w, closed: false };
    // click on first node to close
    if (penState.nodes.length >= 1) {
      var first = penState.nodes[0]; var fs = worldToScreen(first); var cur = worldToScreen(w);
      if (penState.nodes.length >= 2 && Math.hypot(fs.x - cur.x, fs.y - cur.y) < 10) { finishPen(true); return; }
    }
    var nd = penAddPoint(w);
    /* pen checkpoint happens on finish */
    drag = { mode: "penHandle", node: nd, moved: false, startWorld: w };
    renderOverlay();
  }
  function applyPenHandle(w, shift) {
    var nd = drag.node; if (!nd) return;
    var dx = w.x - drag.startWorld.x, dy = w.y - drag.startWorld.y;
    if (Math.hypot(dx, dy) > 1) drag.moved = true;
    nd.outX = nd.x + dx; nd.outY = nd.y + dy; nd.inX = nd.x - dx; nd.inY = nd.y - dy; nd.type = "symmetric";
    if (shift) { /* keep symmetric */ }
    penState.cursor = w; renderOverlay();
  }

  /* --------------------------- style controls -------------------------- */
  function applyToSelection(fn, noPropagate) { if (!selection.length) return; commit(function () { selection.forEach(function (id) { var s = findById(id); if (s) applyRecursive(s, fn, noPropagate); }); }); }
  function applyRecursive(s, fn, noPropagate) { fn(s); if (!noPropagate && s.type === "group") (s.children || []).forEach(function (c) { applyRecursive(c, fn, noPropagate); }); }
  function setStyleProp(key, value) { applyToSelection(function (s) { s[key] = value; }, key === "opacity"); }

  /* ============================== grouping ============================= */
  function groupSelection() {
    var shapes = selectedShapes(); if (shapes.length < 2) return;
    // only top-level shapes can be grouped together simply
    commit(function () {
      // order by document order
      var ids = shapes.map(function (s) { return s.id; });
      var ordered = doc.shapes.filter(function (s) { return ids.indexOf(s.id) >= 0; });
      var insertAt = doc.shapes.indexOf(ordered[0]);
      ordered.forEach(function (s) { var idx = doc.shapes.indexOf(s); doc.shapes.splice(idx, 1); });
      var grp = mkGroup(ordered); grp.matrix = M.identity(); grp.name = "Group";
      insertAt = clamp(insertAt, 0, doc.shapes.length); doc.shapes.splice(insertAt, 0, grp); selection = [grp.id];
    });
  }
  function ungroupSelection() {
    var shapes = selectedShapes(); if (shapes.length !== 1 || shapes[0].type !== "group") return; var grp = shapes[0];
    commit(function () {
      var parentList = siblingsOf(grp); var idx = parentList.indexOf(grp); var gm = grp.matrix;
      var kids = (grp.children || []).map(function (c) { var k = clone(c); k.matrix = M.mul(gm, k.matrix); return k; });
      parentList.splice(idx, 1); kids.forEach(function (k, i) { parentList.splice(idx + i, 0, k); });
      selection = kids.map(function (k) { return k.id; });
    });
  }

  /* ---------------------------- alignment ------------------------------ */
  function alignSelection(mode) {
    var shapes = selectedShapes(); if (!shapes.length) return;
    var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); }); if (!acc) return;
    var single = shapes.length === 1;
    // align relative to union (multi) or document (single)?
    var ref = single ? { x0: 0, y0: 0, x1: doc.width, y1: doc.height } : acc;
    commit(function () {
      shapes.forEach(function (sh) {
        var b = worldAABB(sh), dx = 0, dy = 0;
        if (mode === "left") dx = ref.x0 - b.x0;
        else if (mode === "right") dx = ref.x1 - b.x1;
        else if (mode === "cx") dx = (ref.x0 + ref.x1) / 2 - (b.x0 + b.x1) / 2;
        else if (mode === "top") dy = ref.y0 - b.y0;
        else if (mode === "bottom") dy = ref.y1 - b.y1;
        else if (mode === "cy") dy = (ref.y0 + ref.y1) / 2 - (b.y0 + b.y1) / 2;
        worldTransformShape(sh, M.translate(dx, dy));
      });
    });
  }

  /* ------------------------------ ordering ----------------------------- */
  function reorder(mode) {
    var shapes = selectedShapes(); if (!shapes.length) return;
    commit(function () {
      shapes.forEach(function (sh) {
        var list = siblingsOf(sh); var idx = list.indexOf(sh); if (idx < 0) return;
        list.splice(idx, 1);
        if (mode === "front") list.push(sh);
        else if (mode === "back") list.unshift(sh);
        else if (mode === "forward") list.splice(Math.min(list.length, idx + 1), 0, sh);
        else if (mode === "backward") list.splice(Math.max(0, idx - 1), 0, sh);
      });
    });
  }

  /* --------------------------- clipboard ------------------------------- */
  function copySelection() { var s = selectedShapes(); if (s.length) clipboard = clone(s); notify("Copied " + s.length); }
  function cutSelection() { var s = selectedShapes(); if (!s.length) return; clipboard = clone(s); commit(function () { removeSelected(); }); notify("Cut"); }
  function pasteClipboard() {
    if (!clipboard.length) return;
    commit(function () {
      var newIds = [];
      clipboard.forEach(function (src) { var c = clone(src); reassignIds(c); c.matrix = M.mul(M.translate(14, 14), c.matrix); doc.shapes.push(c); newIds.push(c.id); });
      selection = newIds;
    });
    notify("Pasted");
  }
  function reassignIds(s) { s.id = newId(); if (s.children) s.children.forEach(reassignIds); }
  function duplicateSelection() {
    var s = selectedShapes(); if (!s.length) return;
    commit(function () { var newIds = []; s.forEach(function (src) { var c = clone(src); reassignIds(c); c.matrix = M.mul(M.translate(14, 14), c.matrix); doc.shapes.push(c); newIds.push(c.id); }); selection = newIds; });
  }
  function removeSelected() { var ids = selection.slice(); ids.forEach(function (id) { removeShape(id); }); selection = []; }
  function removeShape(id) { function walk(list) { for (var i = 0; i < list.length; i++) { if (list[i].id === id) { list.splice(i, 1); return true; } if (list[i].children && walk(list[i].children)) return true; } return false; } walk(doc.shapes); }

  /* ------------------------------- nudge ------------------------------- */
  function nudge(dx, dy) { if (!selection.length) return; commit(function () { selection.forEach(function (id) { var s = findById(id); if (s) worldTransformShape(s, M.translate(dx, dy)); }); }); }

  /* ------------------------------- zoom -------------------------------- */
  function zoomAt(factor, clientX, clientY) {
    var stage = stageEl(); var r = stage.getBoundingClientRect();
    var sx = (clientX == null ? r.width / 2 : clientX - r.left), sy = (clientY == null ? r.height / 2 : clientY - r.top);
    var before = clientToWorld(clientX == null ? r.left + r.width / 2 : clientX, clientY == null ? r.top + r.height / 2 : clientY);
    view.zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    view.panX = sx - view.zoom * before.x; view.panY = sy - view.zoom * before.y;
    applyView(); renderOverlay();
  }
  function zoomFit() {
    var stage = stageEl(); var r = stage.getBoundingClientRect();
    var acc = null; doc.shapes.forEach(function (s) { acc = combineBBox(acc, worldAABB(s)); });
    var bw = acc ? (acc.x1 - acc.x0) : doc.width, bh = acc ? (acc.y1 - acc.y0) : doc.height;
    var bx = acc ? acc.x0 : 0, by = acc ? acc.y0 : 0;
    if (bw <= 0) bw = doc.width; if (bh <= 0) bh = doc.height;
    var pad = 40; var z = clamp(Math.min((r.width - pad * 2) / bw, (r.height - pad * 2) / bh), MIN_ZOOM, MAX_ZOOM);
    view.zoom = z; view.panX = r.width / 2 - z * (bx + bw / 2); view.panY = r.height / 2 - z * (by + bh / 2);
    applyView(); renderOverlay();
  }
  function zoom100() { var stage = stageEl(); var r = stage.getBoundingClientRect(); var cx = r.width / 2, cy = r.height / 2; var before = clientToWorld(r.left + cx, r.top + cy); view.zoom = 1; view.panX = cx - before.x; view.panY = cy - before.y; applyView(); renderOverlay(); }

  /* ----------------------------- keyboard ------------------------------ */
  function isTyping(e) { var t = e.target; return t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable); }
  function onKeyDown(e) {
    if (e.key === " " && !isTyping(e)) { spaceDown = true; stageEl().classList.add("panning"); }
    // finish/cancel transient
    if (e.key === "Escape") {
      if (penState) { cancelPen(); e.preventDefault(); return; }
      if (polyState) { cancelPolygon(); e.preventDefault(); return; }
      if (drag) { drag = null; render(); return; }
      if (nodeEditMode) { nodeEditMode = false; selectedNode = -1; render(); return; }
      clearSelection(); render(); return;
    }
    if (e.key === "Enter") {
      if (penState) { e.preventDefault(); finishPen(false); return; }
      if (polyState) { e.preventDefault(); finishPolygon(); return; }
    }
    if (isTyping(e)) return;
    var ctrl = e.ctrlKey || e.metaKey;
    // tool shortcuts
    if (!ctrl) {
      var k = e.key.toLowerCase();
      if (k === "v") setTool("select");
      else if (k === "r") setTool("rect");
      else if (k === "o") setTool("ellipse");
      else if (k === "l") setTool("line");
      else if (k === "p") setTool("polygon");
      else if (k === "b") setTool("pen");
    }
    if (e.key === "Delete" || e.key === "Backspace") { if (selection.length) { e.preventDefault(); if (nodeEditMode) deleteSelectedNode(); else commit(function () { removeSelected(); }); } return; }
    if (ctrl && k2(e, "z")) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (ctrl && k2(e, "y")) { e.preventDefault(); redo(); return; }
    if (ctrl && k2(e, "c")) { e.preventDefault(); copySelection(); return; }
    if (ctrl && k2(e, "x")) { e.preventDefault(); cutSelection(); return; }
    if (ctrl && k2(e, "v")) { e.preventDefault(); pasteClipboard(); return; }
    if (ctrl && k2(e, "d")) { e.preventDefault(); duplicateSelection(); return; }
    if (ctrl && k2(e, "a")) { e.preventDefault(); selection = doc.shapes.map(function (s) { return s.id; }); render(); return; }
    if (ctrl && k2(e, "g")) { e.preventDefault(); if (e.shiftKey) ungroupSelection(); else groupSelection(); return; }
    if (ctrl && (e.key === "0")) { e.preventDefault(); zoomFit(); return; }
    if (ctrl && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomAt(1.2); return; }
    if (ctrl && e.key === "-") { e.preventDefault(); zoomAt(1 / 1.2); return; }
    // zoom +/- without ctrl too
    if (!ctrl && (e.key === "+" || e.key === "=")) { zoomAt(1.2); return; }
    if (!ctrl && e.key === "-") { zoomAt(1 / 1.2); return; }
    // arrow nudge
    var step = e.shiftKey ? 10 : 1;
    if (e.key === "ArrowLeft") { e.preventDefault(); nudge(-step, 0); return; }
    if (e.key === "ArrowRight") { e.preventDefault(); nudge(step, 0); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); nudge(0, -step); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); nudge(0, step); return; }
  }
  function k2(e, key) { return e.key && e.key.toLowerCase() === key; }
  function onKeyUp(e) { if (e.key === " ") { spaceDown = false; stageEl().classList.remove("panning"); } }

  /* ============================== wiring =============================== */
  function wire() {
    var stage = stageEl();
    stage.addEventListener("pointerdown", onPointerDown);
    stage.addEventListener("pointermove", onPointerMove);
    stage.addEventListener("pointerup", onPointerUp);
    stage.addEventListener("pointercancel", onPointerCancel);
    stage.addEventListener("lostpointercapture", function () {});
    stage.addEventListener("dblclick", onDblClick);
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("contextmenu", function (e) { e.preventDefault(); });

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    document.querySelectorAll(".tool").forEach(function (b) { b.addEventListener("click", function () { setTool(b.dataset.tool); }); });

    byId("btnNew").addEventListener("click", newDoc);
    byId("btnSample").addEventListener("click", function () { commit(function () { doc = buildSample(); selection = []; nodeEditMode = false; }); zoomFit(); notify("Loaded starter artwork", "success"); });
    byId("btnOpen").addEventListener("click", function () { byId("fileOpen").click(); });
    byId("fileOpen").addEventListener("change", onFileOpen);
    byId("btnExportSVG").addEventListener("click", function () { download("artwork.svg", exportSVGString(), "image/svg+xml;charset=utf-8"); notify("SVG exported", "success"); });
    byId("btnCopySVG").addEventListener("click", copySVG);
    byId("btnExportPNG").addEventListener("click", exportPNG);
    byId("btnUndo").addEventListener("click", undo);
    byId("btnRedo").addEventListener("click", redo);
    byId("btnZoomOut").addEventListener("click", function () { zoomAt(1 / 1.2); });
    byId("btnZoomIn").addEventListener("click", function () { zoomAt(1.2); });
    byId("btnZoomReset").addEventListener("click", zoom100);
    byId("btnZoomFit").addEventListener("click", zoomFit);

    // inspector: transform
    wireNum("propX", function (v) { setWorldX(v); });
    wireNum("propY", function (v) { setWorldY(v); });
    wireNum("propW", function (v) { setWorldW(v); });
    wireNum("propH", function (v) { setWorldH(v); });
    wireNum("propRot", function (v) { setWorldRot(v); });
    wireNum("propRx", function (v) { applyToSelection(function (s) { if (s.type === "rect") { s.rx = Math.max(0, v); s.ry = Math.max(0, v); } }); });
    byId("propName").addEventListener("change", function () { var v = byId("propName").value; if (selection.length === 1) { commit(function () { var s = findById(selection[0]); if (s) s.name = v; }); } });

    // style
    wireColor("propFill", "propFillHex", function (v) { setStyleProp("fill", v); setStyleProp("fillNone", false); });
    wireColor("propStroke", "propStrokeHex", function (v) { setStyleProp("stroke", v); setStyleProp("strokeNone", false); });
    byId("propFillNone").addEventListener("change", function () { var v = byId("propFillNone").checked; applyToSelection(function (s) { s.fillNone = v; }); });
    byId("propStrokeNone").addEventListener("change", function () { var v = byId("propStrokeNone").checked; applyToSelection(function (s) { s.strokeNone = v; }); });
    wireNum("propStrokeWidth", function (v) { setStyleProp("strokeWidth", Math.max(0, v)); });
    wireNum("propOpacity", function (v) { setStyleProp("opacity", clamp(v / 100, 0, 1)); });
    wireNum("propFillOpacity", function (v) { setStyleProp("fillOpacity", clamp(v / 100, 0, 1)); });
    wireNum("propStrokeOpacity", function (v) { setStyleProp("strokeOpacity", clamp(v / 100, 0, 1)); });
    byId("propDash").addEventListener("change", function () { setStyleProp("strokeDasharray", byId("propDash").value); });
    byId("propLinecap").addEventListener("change", function () { setStyleProp("strokeLinecap", byId("propLinecap").value); });
    byId("propLinejoin").addEventListener("change", function () { setStyleProp("strokeLinejoin", byId("propLinejoin").value); });
    byId("propFillRule").addEventListener("change", function () { setStyleProp("fillRule", byId("propFillRule").value); });

    // node editing
    byId("btnNodeEdit").addEventListener("click", function () { nodeEditMode = !nodeEditMode; if (!nodeEditMode) selectedNode = -1; render(); });
    byId("btnNodeCorner").addEventListener("click", function () { setNodeType("corner"); });
    byId("btnNodeSmooth").addEventListener("click", function () { setNodeType("smooth"); });
    byId("btnNodeSymmetric").addEventListener("click", function () { setNodeType("symmetric"); });
    byId("btnNodeInsert").addEventListener("click", function () { var s = selectedShapes(); if (s.length === 1 && s[0].type === "path" && s[0].nodes.length >= 2) insertNodeAtSegment(s[0], 0); });
    byId("btnNodeDelete").addEventListener("click", deleteSelectedNode);
    byId("propPathClosed").addEventListener("change", function () { var v = byId("propPathClosed").checked; applyToSelection(function (s) { if (s.type === "path") s.closed = v; }); });

    // arrange
    byId("btnGroup").addEventListener("click", groupSelection);
    byId("btnUngroup").addEventListener("click", ungroupSelection);
    byId("alignLeft").addEventListener("click", function () { alignSelection("left"); });
    byId("alignCX").addEventListener("click", function () { alignSelection("cx"); });
    byId("alignRight").addEventListener("click", function () { alignSelection("right"); });
    byId("alignTop").addEventListener("click", function () { alignSelection("top"); });
    byId("alignCY").addEventListener("click", function () { alignSelection("cy"); });
    byId("alignBottom").addEventListener("click", function () { alignSelection("bottom"); });
    byId("btnFront").addEventListener("click", function () { reorder("front"); });
    byId("btnForward").addEventListener("click", function () { reorder("forward"); });
    byId("btnBackward").addEventListener("click", function () { reorder("backward"); });
    byId("btnBack").addEventListener("click", function () { reorder("back"); });

    // document
    wireNum("docW", function (v) { commit(function () { doc.width = Math.max(1, v); }); });
    wireNum("docH", function (v) { commit(function () { doc.height = Math.max(1, v); }); });
    byId("docBg").addEventListener("change", function () { commit(function () { doc.background = byId("docBg").value; setChecked("docBgNone", false); }); });
    byId("docBgNone").addEventListener("change", function () { var v = byId("docBgNone").checked; commit(function () { doc.background = v ? null : "#ffffff"; }); });

    // resize observer
    if (window.ResizeObserver) { var ro = new ResizeObserver(function () { renderOverlay(); }); ro.observe(byId("canvasWrap")); }
    else window.addEventListener("resize", function () { renderOverlay(); });
  }
  function wireNum(id, fn) { var inp = byId(id); inp.addEventListener("change", function () { var v = parseFloat(inp.value); if (!Number.isFinite(v)) return; fn(v); }); }
  function wireColor(colorId, hexId, fn) {
    var c = byId(colorId), h = byId(hexId);
    c.addEventListener("input", function () { h.value = c.value; fn(c.value); });
    h.addEventListener("change", function () { var v = h.value.trim(); if (/^#[0-9a-fA-F]{3,8}$/.test(v) || /^[a-zA-Z]+$/.test(v)) { c.value = colorVal(v); fn(v); } });
  }

  function onDblClick(e) {
    var shapeEl = e.target.closest ? e.target.closest(".shp") : null;
    if (shapeEl && !shapeEl.classList.contains("doc-bg")) {
      var id = shapeEl.getAttribute("data-id"); var s = findById(id);
      if (s && s.type === "path") { selectOnly(id); nodeEditMode = true; selectedNode = -1; render(); e.preventDefault(); return; }
    }
    // finish polygon on double click
    if (tool === "polygon" && polyState) { finishPolygon(); return; }
    if (tool === "pen" && penState) { finishPen(false); return; }
  }
  function onWheel(e) {
    e.preventDefault();
    var factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(factor, e.clientX, e.clientY);
  }
  function onFileOpen(e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var reader = new FileReader();
    reader.onload = function () { try { importSVGText(String(reader.result)); } catch (err) { notify("Could not read file", "error"); } };
    reader.onerror = function () { notify("Could not read file", "error"); };
    // validate it's text/svg-ish before parsing
    reader.readAsText(f);
    e.target.value = ""; // allow re-opening same file
  }
  function copySVG() {
    var str = exportSVGString();
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(str).then(function () { notify("SVG copied to clipboard", "success"); }, function () { fallbackCopy(str); }); }
    else fallbackCopy(str);
  }
  function fallbackCopy(str) { try { var ta = document.createElement("textarea"); ta.value = str; ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); document.body.removeChild(ta); notify("SVG copied", "success"); } catch (e) { notify("Copy failed", "error"); } }

  /* ------------------------- transform field setters ------------------- */
  function curUnion() { var shapes = selectedShapes(); var acc = null; shapes.forEach(function (sh) { acc = combineBBox(acc, worldAABB(sh)); }); return acc; }
  function setWorldX(v) { var acc = curUnion(); if (!acc) return; var dx = v - acc.x0; commit(function () { selection.forEach(function (id) { var s = findById(id); if (s) worldTransformShape(s, M.translate(dx, 0)); }); }); }
  function setWorldY(v) { var acc = curUnion(); if (!acc) return; var dy = v - acc.y0; commit(function () { selection.forEach(function (id) { var s = findById(id); if (s) worldTransformShape(s, M.translate(0, dy)); }); }); }
  function setWorldW(v) { var shapes = selectedShapes(); if (!shapes.length) return; var acc = curUnion(); if (!acc) return; var cur = acc.x1 - acc.x0; if (cur < 1e-9) return; var f = Math.max(0, v) / cur; var ax = acc.x0; commit(function () { shapes.forEach(function (s) { worldTransformShape(s, M.mul(M.translate(ax, acc.y0), M.mul(M.scale(f, 1), M.translate(-ax, -acc.y0)))); }); }); }
  function setWorldH(v) { var shapes = selectedShapes(); if (!shapes.length) return; var acc = curUnion(); if (!acc) return; var cur = acc.y1 - acc.y0; if (cur < 1e-9) return; var f = Math.max(0, v) / cur; var ay = acc.y0; commit(function () { shapes.forEach(function (s) { worldTransformShape(s, M.mul(M.translate(acc.x0, ay), M.mul(M.scale(1, f), M.translate(-acc.x0, -ay)))); }); }); }
  function setWorldRot(v) { var shapes = selectedShapes(); if (shapes.length !== 1) return; var s = shapes[0]; var cur = M.decompose(s.matrix).rotDeg; var delta = (v - cur) * Math.PI / 180; var c = worldCenter(s); commit(function () { worldTransformShape(s, M.mul(M.translate(c.x, c.y), M.mul(M.rotate(delta), M.translate(-c.x, -c.y)))); }); }

  /* ------------------------------- new doc ----------------------------- */
  function newDoc() {
    commit(function () { doc = { width: 800, height: 600, background: "#ffffff", shapes: [] }; selection = []; nodeEditMode = false; });
    notify("New empty document", "success");
  }

  /* ----------------------------- sample art ---------------------------- */
  function buildSample() {
    function st(o, props) { for (var k in props) o[k] = props[k]; return o; }
    var shapes = [];
    // sky
    shapes.push(st(mkRect(0, 0, 800, 600), { name: "Sky", fill: "#cfe8ff", strokeNone: true, stroke: "none" }));
    // sun
    shapes.push(st(mkEllipse(660, 130, 70, 70), { name: "Sun", fill: "#ffd166", stroke: "#f4a733", strokeWidth: 3 }));
    // hills (cubic path)
    var hill = mkPath([node(0, 430), st(node(200, 300), { outX: 120, outY: 300, inX: 280, inY: 300 }), st(node(420, 470), { outX: 340, outY: 470, inX: 500, inY: 470 }), st(node(640, 330), { outX: 560, outY: 330, inX: 720, inY: 330 }), st(node(800, 430), { outX: 760, outY: 430, inX: 800, inY: 430 })], false);
    // build hill properly with smooth nodes
    hill.nodes = [
      st(node(0, 460), { outX: 120, outY: 420, inX: 0, inY: 460 }),
      st(node(220, 360), { outX: 300, outY: 360, inX: 140, inY: 360 }),
      st(node(420, 470), { outX: 520, outY: 470, inX: 320, inY: 470 }),
      st(node(640, 350), { outX: 720, outY: 350, inX: 560, inY: 350 }),
      st(node(800, 440), { outX: 800, outY: 440, inX: 760, inY: 420 })
    ];
    hill.closed = true; // close to bottom edge automatically? keep open; fill works with open subpath auto-close
    hill.closed = false;
    st(hill, { name: "Hills", fill: "#8fce9b", stroke: "#5fa777", strokeWidth: 2 });
    shapes.push(hill);
    // ground
    shapes.push(st(mkRect(0, 470, 800, 130), { name: "Ground", fill: "#7cb889", strokeNone: true, stroke: "none" }));
    // house group
    var house = mkGroup([
      st(mkRect(300, 360, 150, 120), { name: "Wall", fill: "#f7d6a3", stroke: "#c99a5b", strokeWidth: 3 }),
      st(mkPolygon([[290, 360], [375, 285], [460, 360]]), { name: "Roof", fill: "#d9665b", stroke: "#a8433a", strokeWidth: 3 }),
      st(mkRect(330, 400, 38, 80), { name: "Door", fill: "#9c6b43", stroke: "#6e4727", strokeWidth: 2 }),
      st(mkRect(395, 395, 42, 42), { name: "Window", fill: "#bfe3ff", stroke: "#6e4727", strokeWidth: 2 }),
      st(mkRect(400, 283, 22, 55), { name: "Chimney", fill: "#c0554a", stroke: "#a8433a", strokeWidth: 2 })
    ]);
    house.name = "House"; shapes.push(house);
    // fence line
    shapes.push(st(mkLine(60, 500, 240, 500), { name: "Fence rail", stroke: "#9c6b43", strokeWidth: 6, strokeLinecap: "round" }));
    return { width: 800, height: 600, background: "#ffffff", shapes: shapes };
  }

  /* ------------------------------- init -------------------------------- */
  function init() {
    var saved = loadLocal();
    doc = saved || buildSample();
    // rebuild id seed to avoid collisions
    var maxId = 0; (function scan(list) { list.forEach(function (s) { var n = parseInt(String(s.id).replace(/^s/, ""), 10); if (isFinite(n)) maxId = Math.max(maxId, n); if (s.children) scan(s.children); }); })(doc.shapes);
    _idc = maxId + 1; _idSeed = _idc;
    wire();
    render();
    // initial view
    requestAnimationFrame(function () { zoomFit(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
