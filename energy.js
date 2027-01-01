// ตัวคำนวณพลังงานจากจุดข้อต่อ 33 จุดของ MediaPipe Pose
// หลักการ: พลังงานรวม = พลังงานขณะยืน (1.3 x อัตราเผาผลาญขณะพัก) + งานกลของร่างกาย / ประสิทธิภาพกล้ามเนื้อ
(function (root) {
  // ประสิทธิภาพกล้ามเนื้อ: ยกขึ้น 25% และผ่อนลง 120% (Margaria) รวมเป็นค่าเดียวเพราะยกขึ้นแล้วต้องผ่อนลงเท่ากัน
  const G = 9.81, EFF = 1 / (1 / .25 + 1 / 1.2), STAND = 1.3, J_PER_KCAL = 4184;
  // ส่วนของร่างกาย: [จุดต้น, จุดปลาย, สัดส่วนมวล, ตำแหน่งจุดศูนย์ถ่วงจากจุดต้น] (สัดส่วนตาม Winter)
  const ARM = (s, e, w, h) => [[s, e, .028, .436], [e, w, .016, .43], [w, h, .006, .5]];
  const LEG = (h, k, a, f) => [[h, k, .1, .433], [k, a, .0465, .433], [a, f, .0145, .5]];
  // thr = พลังงานขั้นต่ำ (จูล ต่อน้ำหนักตัว 60 กก.) ที่นับเป็นการเคลื่อนไหวจริง ไม่ใช่การสั่นของจุด
  const GROUPS = [
    { part: 'trunk', thr: 3, segs: [['ms', 'mh', .497, .5], ['ms', 0, .081, .8]], need: [11, 12, 23, 24] },
    { part: 'arms', thr: .5, segs: ARM(11, 13, 15, 19), need: [11, 13, 15] },
    { part: 'arms', thr: .5, segs: ARM(12, 14, 16, 20), need: [12, 14, 16] },
    { part: 'legs', thr: 1.2, segs: LEG(23, 25, 27, 31), need: [23, 25, 27] },
    { part: 'legs', thr: 1.2, segs: LEG(24, 26, 28, 32), need: [24, 26, 28] },
  ];
  const rmr = p => 10 * p.weight + 6.25 * p.height - 5 * p.age + (p.sex === 'm' ? 5 : -161); // Mifflin-St Jeor, kcal/วัน
  // วิธีนับจังหวะของแต่ละท่า (ระยะเทียบส่วนสูง): phase คืน 1 / -1 เมื่อเข้าจังหวะ, 0 เมื่ออยู่ระหว่างทาง
  // ปกตินับทุกครั้งที่สลับข้าง ส่วน cycle นับหนึ่งเมื่อครบรอบ
  const split = (d, k) => d > k ? 1 : d < -k ? -1 : 0;
  const COUNT = {
    wai: { need: [27, 28], phase: (q, d, dy) => split(dy(27, 28), .03) },                     // เท้าข้างหนึ่งยกสูงกว่าอีกข้าง
    sway: { need: [15, 16], phase: (q, d, dy) => split(dy(15, 16), .1) },                     // มือข้างหนึ่งสูงกว่าอีกข้าง
    powder: { need: [0, 15, 16], phase: (q, d) => split(d(15, 0) - d(16, 0), .08) },          // มือข้างไหนใกล้หน้ากว่า
    lift: { need: [0, 11, 12, 15, 16], cycle: true, phase: (q, d, dy) => dy(15, 0) < 0 && dy(16, 0) < 0 ? 1 : dy(15, 11) > .03 && dy(16, 12) > .03 ? -1 : 0 }, // สองมือเหนือจมูก แล้วลดต่ำกว่าไหล่
    la: { need: [15, 16], cycle: true, phase: (q, d) => d(15, 16) < .1 ? 1 : d(15, 16) > .25 ? -1 : 0 }, // มือแยกแล้วมาประนม
  };
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  class Energy {
    constructor(p) { // p: weight กก., height ซม., age ปี, sex 'f'|'m', cal ตัวคูณปรับเทียบ
      this.p = p;
      this.standW = Math.max(rmr(p), 500) * STAND / 86400 * J_PER_KCAL; // วัตต์
      this.active = 0; this.work = { trunk: 0, arms: 0, legs: 0 };
      this.count = 0; this.side = 0; this.win = []; this.series = []; this.bin = { t: 0, j: 0 };
      this.scale = 0; this.reset();
    }
    reset() { this.f1 = this.f2 = null; this.last = null; this.g = GROUPS.map(() => null); }
    get mech() { const w = this.work; return w.trunk + w.arms + w.legs; }
    get moveKcal() { return this.mech / EFF / J_PER_KCAL; }
    get kcal() { return this.active * this.standW / J_PER_KCAL + this.moveKcal; }
    toMet(watt) { return watt * 3600 / J_PER_KCAL / this.p.weight; } // 1 MET = 1 kcal/กก./ชม.
    get avgMet() { return this.active ? this.kcal / (this.active / 3600) / this.p.weight : 0; }
    get met() {
      let t = 0, j = 0; for (const w of this.win) { t += w.t; j += w.j; }
      return t ? this.toMet(this.standW + j / EFF / t) : 0;
    }
    // lm: 33 จุด (พิกัด 0-1), w/h: ขนาดภาพ, t: วินาที
    update(lm, w, h, t) {
      const vis = i => (lm[i].visibility ?? 1) > .5;
      const raw = lm.map(q => ({ x: q.x * w, y: q.y * h }));
      const dt = this.last == null ? 0 : t - this.last;
      if (this.last != null && dt <= 0) return;
      if (!this.f1 || dt > .6) { this.reset(); this.f1 = raw.map(q => ({ ...q })); this.f2 = raw.map(q => ({ ...q })); this.last = t; return; }
      this.last = t;
      const a = 1 - Math.exp(-2 * Math.PI * 3 * dt); // กรองความถี่ต่ำ 3 Hz สองชั้น
      for (let i = 0; i < 33; i++) for (const k of ['x', 'y']) {
        this.f1[i][k] += a * (raw[i][k] - this.f1[i][k]);
        this.f2[i][k] += a * (this.f1[i][k] - this.f2[i][k]);
      }
      const q = this.f2, H = this.p.height / 100;
      const ms = mid(q[11], q[12]), mh = mid(q[23], q[24]), at = i => i === 'ms' ? ms : i === 'mh' ? mh : q[i];
      // เมตรต่อพิกเซล จากความยาวลำตัว (+ขา ถ้าเห็นครบ) เทียบส่วนสูงจริง
      let len = dist(ms, mh), frac = .288;
      const legs = [[23, 25, 27], [24, 26, 28]].filter(l => l.every(vis)).map(l => dist(q[l[0]], q[l[1]]) + dist(q[l[1]], q[l[2]]));
      if (legs.length) { len += Math.max(...legs); frac = .779; }
      if (len < 10) return;
      const s = frac * H / len;
      this.scale = this.scale ? this.scale + (1 - Math.exp(-dt / 4)) * (s - this.scale) : s;
      const S = this.scale, M = this.p.weight;
      let add = 0; const got = { trunk: 0, arms: 0, legs: 0 };
      GROUPS.forEach((g, gi) => {
        if (!g.need.every(vis)) { this.g[gi] = null; return; }
        const c = g.segs.map(([i, j, , f]) => { const A = at(i), B = at(j); return { x: A.x + (B.x - A.x) * f, y: A.y + (B.y - A.y) * f }; });
        const st = this.g[gi];
        if (!st) { this.g[gi] = { c, pe: 0, low: null, top: 0 }; return; }
        let ke = 0;
        g.segs.forEach(([, , m], k) => {
          const dx = (c[k].x - st.c[k].x) * S, dy = (c[k].y - st.c[k].y) * S, v2 = Math.min((dx * dx + dy * dy) / (dt * dt), 36);
          ke += .5 * m * M * v2; st.pe -= m * M * G * dy;
        });
        st.c = c;
        const E = st.pe + ke;
        if (st.low == null) { st.low = st.top = E; return; }
        // นับเฉพาะงานบวก (ยกขึ้น/เร่ง) ที่เกินเกณฑ์สัญญาณรบกวน
        const thr = g.thr * M / 60;
        if (E > st.top) { if (E - st.low > thr) { const d = E - (st.top - st.low > thr ? st.top : st.low); got[g.part] += d; add += d; } st.top = E; }
        else if (st.top - E > thr || (st.top - st.low <= thr && E < st.low)) { st.low = st.top = E; }
      });
      // เพดาน 6 วัตต์/กก. กันค่ากระโดดเมื่อจับจุดผิด แล้วคูณค่าปรับเทียบ
      const fix = (add > 6 * M * dt ? 6 * M * dt / add : 1) * (this.p.cal || 1);
      add *= fix; for (const k in got) this.work[k] += got[k] * fix;
      this.active += dt;
      this.win.push({ t: dt, j: add }); let sum = this.win.reduce((n, x) => n + x.t, 0);
      while (sum > 8) sum -= this.win.shift().t;
      this.bin.t += dt; this.bin.j += add;
      if (this.bin.t >= 5) { this.series.push(this.toMet(this.standW + this.bin.j / EFF / this.bin.t)); this.bin = { t: 0, j: 0 }; }
      const c = COUNT[this.p.move || 'sway'];
      if (c.need.every(vis)) {
        const n = c.phase(q, (a, b) => dist(q[a], q[b]) * S / H, (a, b) => (q[a].y - q[b].y) * S / H);
        if (n && n !== this.side) { this.side = n; if (!c.cycle || n > 0) this.count++; }
      }
    }
  }

  // โครงร่างตัวอย่างของแต่ละท่า (ใช้แสดงบนหน้าแรกและทดสอบสูตร)
  // เฟรมหลัก: l/r = ข้อมือเทียบกึ่งกลางไหล่, lean = เอนตัว, fl/fr = ยกเท้า, bow = ก้มศีรษะ
  const W = { l: [-.012, .05], r: [.012, .05] };
  const KEYS = {
    wai: [{ ...W, fl: .055, lean: .012 }, { ...W }, { ...W, fr: .055, lean: -.012 }, { ...W }],
    sway: [{ l: [-.2, -.14], r: [.25, .07], lean: -.03, fr: .012 }, { l: [-.27, .02], r: [.27, .02] }, { l: [-.25, .07], r: [.2, -.14], lean: .03, fl: .012 }, { l: [-.27, .02], r: [.27, .02] }],
    powder: [{ l: [-.065, -.085], r: [.27, .03], lean: -.018, fr: .02 }, { l: [-.23, .03], r: [.23, .03] }, { l: [-.27, .03], r: [.065, -.085], lean: .018, fl: .02 }, { l: [-.23, .03], r: [.23, .03] }],
    lift: [{ l: [-.1, .195], r: [.1, .195] }, { l: [-.2, -.07], r: [.2, -.07], fl: .015 }, { l: [-.17, -.18], r: [.17, -.18], fr: .025 }, { l: [-.25, .07], r: [.25, .07] }],
    la: [{ l: [-.2, -.14], r: [.24, .08], lean: -.025, fr: .015 }, { l: [-.24, .07], r: [.2, .14], lean: -.015 }, { ...W }, { ...W, bow: .03 }],
  };
  function demoPose(t, move = 'sway', period = move === 'la' ? 8 : move === 'lift' ? 6 : 4) {
    const K = KEYS[move], u = ((t / period % 1) + 1) % 1 * K.length, A = K[Math.floor(u)], B = K[(Math.floor(u) + 1) % K.length], f = u % 1, e = f * f * (3 - 2 * f);
    const mix = (a = 0, b = 0) => a + (b - a) * e, v = k => mix(A[k], B[k]), two = k => [mix(A[k][0], B[k][0]), mix(A[k][1], B[k][1])];
    const P = Array.from({ length: 33 }, () => ({ x: .5, y: .2, visibility: 1 })), set = (i, x, y) => { P[i].x = x; P[i].y = y; };
    const lean = v('lean'), bow = v('bow'), fl = v('fl'), fr = v('fr'), hx = .5 + lean, hy = .52 + Math.abs(lean) * .2, sx = hx + lean * .8, sy = hy - .22 + bow * .4;
    set(0, sx + lean * .3, sy - .1 + bow);
    for (const [k, o] of [[7, -.03], [8, .03], [2, -.012], [5, .012]]) set(k, P[0].x + o, P[0].y - .01);
    [[11, 13, 15, 19, -1, two('l')], [12, 14, 16, 20, 1, two('r')]].forEach(([a, b, c, h, m, w]) => {
      const x = sx + m * .075; let dx = sx + w[0] - x, dy = w[1], d = Math.hypot(dx, dy) || 1e-3;
      if (d > .204) { dx *= .204 / d; dy *= .204 / d; d = .204; }
      // ข้อศอก: แขนท่อนบน .105 ท่อนล่าง .1 เลือกด้านที่ชี้ออกและลงล่าง
      const q = (d * d + .105 ** 2 - .1 ** 2) / (2 * d), z = Math.sqrt(Math.max(0, .105 ** 2 - q * q));
      const el = [1, -1].map(s => [x + dx / d * q - s * dy / d * z, sy + dy / d * q + s * dx / d * z]).sort((i, j) => m * j[0] + j[1] - m * i[0] - i[1])[0];
      const wx = x + dx, wy = sy + dy, near = Math.abs(w[0]) < .04, hl = Math.hypot(wx - el[0], wy - el[1]) || 1;
      set(a, x, sy); set(b, el[0], el[1]); set(c, wx, wy); set(h, near ? wx : wx + (wx - el[0]) / hl * .03, near ? wy - .03 : wy + (wy - el[1]) / hl * .03 - .006);
    });
    [[23, 25, 27, 31, -1, fl], [24, 26, 28, 32, 1, fr]].forEach(([a, b, c, d, m, up]) => {
      const x = hx + m * .045, ax = .5 + m * .06;
      set(a, x, hy); set(c, ax, .9 - up); set(b, (x + ax) / 2 + m * (.012 + up * .5), (hy + .9) / 2 - up * .6); set(d, ax + m * .025, .93 - up);
    });
    return P;
  }
  root.Energy = Energy; root.demoPose = demoPose;
})(typeof window === 'undefined' ? globalThis : window);
