/*
 * A little pixel person who drops onto the home page a few seconds after it
 * loads and walks back and forth along the bottom of the window.
 *
 * Hold Space and let go, or pull down on a touch screen and let go, to make
 * it jump up and onward the way it faces: the longer the hold, or the further
 * the pull, the higher it goes. The arrow keys, or a sideways swipe, turn it
 * around, in the air too. Until it first jumps or turns, a faint hint above
 * its head says how, keeping clear of the page's own text as it follows.
 *
 * The sides and top of the window are walls. The name, the footer links and
 * the round social links are solid where they are drawn: it lands on them,
 * walks along and off them, bumps its head on them and bounces off them, and
 * rides along when the page moves under it. Only its body is solid, not its
 * arms, and it takes small steps and clipped corners in its stride, so
 * nothing that visibly misses it can stop it.
 */
(function () {
    "use strict";

    const heading = document.querySelector(".page-home h1");
    if (!heading || matchMedia("(prefers-reduced-motion: reduce)").matches) {
        return;
    }

    const SPAWN_DELAY_MS = 3000;
    const HINT_MS = 6000; // how long the hint stays up after the first landing
    const SCALE = 2; // CSS pixels per sprite pixel
    const GRAVITY = 1500; // px/s²
    const WALK_SPEED = 32; // px/s
    const LAND_PAUSE = 0.18; // seconds spent crouched after landing
    const MAX_HOLD_MS = 1000; // Space hold for a full-strength jump
    const FULL_PULL = 0.3; // share of the window height pulled for a full-strength jump
    const MAX_RISE = 0.8; // share of the window height a full-strength jump rises
    const WALL_BOUNCE = 0.55; // share of sideways speed kept off a wall
    const BUMP_BOUNCE = 0.2; // share of upward speed kept, heading down, after a bump
    const CROWN = 0.6; // share of a round link's radius, either side of its top, that can be stood on
    const STEP = 2 * SCALE; // px of rise or drop walked over, and of a corner slipped past
    const TOUCH_SLOP = 16; // px a touch moves before it counts as a pull or a swipe
    const EPS = 0.01; // px of overlap ignored, so touching is not hitting
    const HINT_GAP = 2; // px between the hint and text it avoids
    const HINT_MARGIN = 8; // px between the hint and the side edges
    const HINT_FOLLOW_TIME = 0.05; // seconds to ease the hint to a new height
    const HINT_DESCENT_SPEED = 600; // px/s cap while following a drop
    const HINT_DETOUR_SPEED = 200; // px/s while lifting over or stepping around text

    // Dark and muted to sit back from the page.
    const PALETTE = {
        H: "#3d332c",
        S: "#9a8676",
        E: "#0b0c0f",
        T: "#3f4d63",
        P: "#2a303c",
        B: "#4f5766",
    };
    const BAR_COLOR = "#857134"; // a dimmed accent gold

    // The sprite sheet: one frame per column, named on top, each letter a
    // PALETTE colour and "." see-through. Facing right; mirrored to face left.
    const SHEET = `
        walk1    walk2    crouch   air
        ..HHH..  ..HHH..  .......  S.....S
        .HHHHH.  .HHHHH.  .......  T.HHH.T
        .HSSES.  .HSSES.  ..HHH..  THHHHHT
        .HSSSS.  .HSSSS.  .HHHHH.  THSSEST
        ..TTT..  ..TTT..  .HSSES.  .HSSSS.
        .TTTTT.  .TTTTT.  .HSSSS.  .TTTTT.
        .TTTTT.  TTTTTTT  ..TTT..  ..TTT..
        .STTTS.  S.TTT.S  .TTTTT.  ..TTT..
        ..PPP..  ..PPP..  STTTTTS  ..PPP..
        ..P.P..  .PP.PP.  .PPPPP.  .P...P.
        ..P.P..  .P...P.  .P...P.  .P...P.
        ..BBBB.  BB...BB  .BB..BB  .B...B.
    `;
    const [names, ...sheetRows] = SHEET.trim().split("\n").map((line) => line.trim().split(/\s+/));
    const FRAMES = Object.fromEntries(names.map((name, i) => [name, sheetRows.map((row) => row[i])]));
    // The first painted row in each frame, used to anchor the hint to the head.
    const FRAME_TOP = Object.fromEntries(
        Object.entries(FRAMES).map(([name, rows]) => [
            name,
            rows.findIndex((row) => [...row].some((code) => PALETTE[code])),
        ]),
    );

    const SPRITE_W = FRAMES.walk1[0].length;
    const SPRITE_H = FRAMES.walk1.length;
    // The canvas also holds the charge bar above the head, a column wider each side.
    const GRID_W = SPRITE_W + 2;
    const GRID_H = SPRITE_H + 3;
    const HALF_WIDTH = (SPRITE_W * SCALE) / 2;
    const HIT = HALF_WIDTH - SCALE; // half the body's width: the arms reaching out are not solid
    const HEIGHT = SPRITE_H * SCALE;

    const canvas = document.createElement("canvas");
    canvas.className = "walker";
    canvas.setAttribute("aria-hidden", "true");
    const ctx = canvas.getContext("2d");

    const hint = document.createElement("div");
    hint.className = "walker-hint";
    hint.setAttribute("aria-hidden", "true");
    hint.innerHTML = matchMedia("(pointer: coarse)").matches
        ? "pull down to jump · swipe to turn"
        : "hold <kbd>space</kbd> to jump · <kbd>←</kbd> <kbd>→</kbd> to turn";

    const textSolids = [heading, ...document.querySelectorAll(".subtle-footer a")];
    const roundSolids = [...document.querySelectorAll(".social-links a")];
    const textProbe = document.createElement("canvas").getContext("2d");
    const range = document.createRange();
    const marker = document.createElement("span");
    marker.style.cssText = "display: inline-block; width: 0; height: 0";

    // x is the middle of the feet and y their bottom, in viewport pixels;
    // `on` is what the walker stands on, or null in the air.
    const walker = { x: 0, y: 0, vx: 0, vy: 0, facing: 1, on: null, pause: 0 };
    const floor = { left: 0, right: 0, top: 0 }; // the bottom of the window
    let lines = []; // the top of each line of text, landed on from above
    let blocks = []; // the ink of each letter and the gaps between, solid from every side
    let circles = []; // the round links, solid, and stood on near the top
    let layout = ""; // where the page was when last measured
    let dpr = 1;
    let pixel = SCALE; // device pixels per sprite pixel
    let charge = null; // { from: "key", since } or { from: "touch", level }
    let touchStart = null; // where a one-finger touch began
    let lastTime = null;
    let hintState = "waiting"; // then "shown" and "gone"
    let hintSize = null;
    let hintPosition = null; // current safe label position

    const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
    const spritePixel = () => pixel / dpr;
    const chord = (r, d) => Math.sqrt(Math.max(0, r * r - d * d)); // half a circle's width at d from its middle

    function sizeCanvas() {
        dpr = window.devicePixelRatio || 1;
        // Whole device pixels per sprite pixel keep the art crisp.
        pixel = Math.max(1, Math.round(SCALE * dpr));
        canvas.width = GRID_W * pixel;
        canvas.height = GRID_H * pixel;
        canvas.style.width = `${canvas.width / dpr}px`;
        canvas.style.height = `${canvas.height / dpr}px`;
    }

    // Measures the page again whenever it has moved since last time (a resize,
    // a rewrap, a round link lifting on hover), keeping the walker where it
    // stands on whatever moved.
    function measure() {
        const now = [innerWidth, innerHeight, devicePixelRatio]
            .concat([...textSolids, ...roundSolids].map((el) => JSON.stringify(el.getBoundingClientRect())))
            .join();
        if (now === layout) {
            return;
        }
        layout = now;
        const restore = footing();
        sizeCanvas();
        measureShapes();
        restore?.();
        walker.y = Math.min(walker.y, floor.top);
        keepInside();
        // Lift it out of anything that moved into it, onto the top.
        for (let tops = topsAt(walker.x, walker.y); tops.length; tops = topsAt(walker.x, walker.y)) {
            walker.y = Math.min(...tops);
        }
        if (walker.on) {
            settle();
        }
    }

    // Remembers where the walker stands on the floor, round link or letter under
    // it, and returns how to put it back there once the page is measured again.
    function footing() {
        let shape = walker.on;
        if (shape?.glyphs) {
            const off = (glyph) => Math.abs((glyph.left + glyph.right) / 2 - walker.x);
            shape = shape.glyphs.reduce((a, b) => (off(b) < off(a) ? b : a));
        }
        const index = solids().indexOf(shape);
        if (index < 0) {
            return null;
        }
        const box = boxOf(shape);
        const along = (walker.x - box.left) / box.size;
        const above = (box.top - walker.y) / box.size;
        return () => {
            const moved = solids()[index];
            if (moved) {
                const next = boxOf(moved);
                walker.x = next.left + along * next.size;
                walker.y = next.top - above * next.size;
            }
        };
    }

    const solids = () => [floor, ...blocks, ...circles];
    const boxOf = (shape) =>
        shape.r
            ? { left: shape.cx - shape.r, top: shape.cy - shape.r, size: 2 * shape.r }
            : { left: shape.left, top: shape.top, size: shape.right - shape.left };

    function measureShapes() {
        Object.assign(floor, { right: innerWidth, top: innerHeight });
        lines = textSolids.flatMap(measureLines);
        blocks = lines.flatMap((line) => [...line.glyphs, ...line.joins]);
        circles = roundSolids.map((link) => {
            const rect = link.getBoundingClientRect();
            return { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2, r: rect.width / 2 };
        });
    }

    // The ink of each letter in `element`, grouped into its lines.
    function measureLines(element) {
        const style = getComputedStyle(element);
        const upper = style.textTransform === "uppercase";
        // Canvas gives letter extents in whole pixels, so measure them large
        // and scale them down.
        const scale = parseFloat(style.fontSize) / 1000;
        textProbe.font = `${style.fontStyle} ${style.fontWeight} 1000px ${style.fontFamily}`;

        const letters = [];
        const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
            for (let i = 0; i < node.length; i++) {
                if (node.data[i].trim()) {
                    range.setStart(node, i);
                    range.setEnd(node, i + 1);
                    const char = upper ? node.data[i].toUpperCase() : node.data[i];
                    letters.push({ char, rect: range.getBoundingClientRect() });
                }
            }
        }
        if (!letters.length) {
            return [];
        }

        // An empty inline block sits on the first line's baseline, and every
        // line's baseline is as far below the top of its letters.
        element.prepend(marker);
        const baseline = marker.getBoundingClientRect().bottom - letters[0].rect.top;
        marker.remove();

        const rows = new Map();
        for (const { char, rect } of letters) {
            const ink = textProbe.measureText(char);
            const y = rect.top + baseline;
            const glyph = {
                left: rect.left - ink.actualBoundingBoxLeft * scale,
                right: rect.left + ink.actualBoundingBoxRight * scale,
                top: y - ink.actualBoundingBoxAscent * scale,
                bottom: y + ink.actualBoundingBoxDescent * scale,
            };
            const row = Math.round(rect.top);
            rows.set(row, [...(rows.get(row) ?? []), glyph]);
        }
        return [...rows.values()].map((glyphs) => {
            glyphs.sort((a, b) => a.left - b.left);
            // The gap between each pair of neighbouring letters is solid too, as
            // high as both letters reach, so that nothing gets up through it
            // however widely the font in use spaces them.
            const joins = glyphs.slice(1).map((glyph, i) => ({
                left: glyphs[i].right,
                right: glyph.left,
                top: Math.max(glyphs[i].top, glyph.top),
                bottom: Math.min(glyphs[i].bottom, glyph.bottom),
            }));
            return {
                left: glyphs[0].left,
                right: Math.max(...glyphs.map((glyph) => glyph.right)),
                top: Math.min(...glyphs.map((glyph) => glyph.top)),
                bottom: Math.max(...glyphs.map((glyph) => glyph.bottom)),
                glyphs,
                joins: joins.filter((join) => join.right > join.left && join.bottom > join.top),
            };
        });
    }

    // The walker is solid as a box HIT either side of x and HEIGHT tall.
    const overlapsX = (shape, x) => x + HIT > shape.left + EPS && x - HIT < shape.right - EPS;
    const blocksAt = (x, y) =>
        blocks.filter((b) => overlapsX(b, x) && y > b.top + EPS && y - HEIGHT < b.bottom - EPS);
    // The tops of the letters and round links the walker would overlap at (x, y).
    const topsAt = (x, y) => [
        ...blocksAt(x, y).map((b) => b.top),
        ...circles.filter((c) => circleContact(c, x, y)).map((c) => c.cy - c.r),
    ];
    const clearAt = (x, y) => !topsAt(x, y).length;

    // The point of the walker's box nearest a circle's middle, if inside it.
    function circleContact(circle, x, y) {
        const px = clamp(circle.cx, x - HIT, x + HIT);
        const py = clamp(circle.cy, y - HEIGHT, y);
        const inside = (px - circle.cx) ** 2 + (py - circle.cy) ** 2 < (circle.r - EPS) ** 2;
        return inside ? { x: px, y: py } : null;
    }

    // Faces the walker `facing` and sends what is left of its sideways speed that way.
    function bounce(facing) {
        walker.facing = facing;
        walker.vx = facing * Math.abs(walker.vx) * WALL_BOUNCE;
    }

    // Stops the walker's head at y - HEIGHT and sends it back down.
    function bump(y) {
        walker.y = y;
        walker.vy = Math.abs(walker.vy) * BUMP_BOUNCE;
    }

    function land(shape) {
        Object.assign(walker, { vx: 0, vy: 0, on: shape, pause: LAND_PAUSE });
    }

    function keepInside() {
        const x = clamp(walker.x, HALF_WIDTH, floor.right - HALF_WIDTH);
        if (x !== walker.x) {
            walker.x = x;
            bounce(x === HALF_WIDTH ? 1 : -1);
        }
    }

    // Moves sideways by a little. A rise of up to STEP is stepped up, or in
    // the air lifted over; anything taller turns the walker back.
    function moveX(dx) {
        if (!dx) {
            return;
        }
        walker.x += dx;
        keepInside();
        const hits = blocksAt(walker.x, walker.y);
        if (hits.length) {
            const top = Math.min(...hits.map((b) => b.top));
            if (walker.y - top <= STEP && clearAt(walker.x, top)) {
                walker.y = top;
            } else {
                walker.x =
                    dx > 0 ? Math.min(...hits.map((b) => b.left)) - HIT : Math.max(...hits.map((b) => b.right)) + HIT;
                bounce(dx > 0 ? -1 : 1);
            }
        }
        circles.forEach(resolveCircle);
    }

    // Moves vertically by a little. Side contacts are handled by moveX; going
    // down, it lands on text tops it crosses, and going up it bumps its head
    // unless it clips a corner by up to STEP, which it slips past.
    function moveY(dy) {
        if (!dy) {
            return;
        }
        const fromY = walker.y;
        walker.y += dy;
        if (dy > 0) {
            const crossed = (shape) =>
                fromY <= shape.top + EPS && walker.y >= shape.top && overlapsX(shape, walker.x);
            const below = [...lines, ...blocks].filter(crossed);
            if (walker.y >= floor.top) {
                below.push(floor);
            }
            if (below.length) {
                const ground = below.reduce((a, b) => (b.top < a.top ? b : a));
                walker.y = ground.top;
                land(ground);
                return;
            }
        } else {
            const hits = blocksAt(walker.x, walker.y);
            if (hits.length) {
                const left = walker.x + HIT - Math.min(...hits.map((b) => b.left));
                const right = Math.max(...hits.map((b) => b.right)) - (walker.x - HIT);
                const slipped = left < right ? walker.x - left : walker.x + right;
                if (Math.min(left, right) <= STEP && clearAt(slipped, walker.y)) {
                    walker.x = slipped;
                    keepInside();
                } else {
                    bump(Math.max(...hits.map((b) => b.bottom)) + HEIGHT);
                }
            }
            if (walker.y < HEIGHT) {
                bump(HEIGHT);
            }
        }
        circles.forEach(resolveCircle);
    }

    // Keeps the walker out of a round link: it stands on the crown, bumps its
    // head under it, and anywhere else is pushed out sideways, bouncing off
    // if it was heading in.
    function resolveCircle(circle) {
        const contact = circleContact(circle, walker.x, walker.y);
        if (!contact) {
            return;
        }
        const head = walker.y - HEIGHT;
        const across = Math.abs(contact.x - circle.cx);
        if (across <= circle.r * CROWN) {
            const reach = chord(circle.r, across);
            const surface = circle.cy - reach;
            if (circle.cy >= walker.y && (!walker.on || walker.y - surface <= STEP)) {
                walker.y = surface;
                if (!walker.on && walker.vy >= 0) {
                    land(circle);
                }
                return;
            }
            if (circle.cy <= head) {
                bump(circle.cy + reach + HEIGHT);
                return;
            }
        }
        const side = Math.sign(walker.x - circle.cx) || walker.facing;
        walker.x = circle.cx + side * (chord(circle.r, clamp(circle.cy, head, walker.y) - circle.cy) + HIT);
        if (walker.on || walker.vx * side < 0) {
            bounce(side);
        }
    }

    // Keeps a walking walker on the highest ground at most STEP above or below
    // its feet, or lets it fall when there is none.
    function settle() {
        let ground = null;
        const consider = (shape, top, rise = EPS) => {
            if (top >= walker.y - rise && top <= walker.y + STEP && (!ground || top < ground.top)) {
                ground = { shape, top };
            }
        };
        consider(floor, floor.top);
        for (const line of lines) {
            if (overlapsX(line, walker.x)) {
                consider(line, line.top, STEP);
            }
        }
        for (const block of blocks) {
            if (overlapsX(block, walker.x)) {
                consider(block, block.top);
            }
        }
        for (const circle of circles) {
            const across = Math.max(Math.abs(walker.x - circle.cx) - HIT, 0);
            if (across <= circle.r * CROWN) {
                consider(circle, circle.cy - chord(circle.r, across));
            }
        }
        if (ground) {
            walker.y = ground.top;
            walker.on = ground.shape;
        } else {
            Object.assign(walker, { on: null, vx: walker.facing * WALK_SPEED, vy: 0 });
        }
    }

    function step(dt) {
        if (walker.on) {
            if (walker.pause > 0) {
                walker.pause -= dt;
            } else {
                moveX(walker.facing * WALK_SPEED * dt);
            }
            settle();
            return;
        }
        walker.vy += GRAVITY * dt;
        // Check for collisions at least every sprite pixel, so nothing thin is skipped.
        const steps = Math.ceil((Math.max(Math.abs(walker.vx), Math.abs(walker.vy)) * dt) / SCALE) || 1;
        for (let i = 0; i < steps && !walker.on; i++) {
            moveX((walker.vx * dt) / steps);
            if (!walker.on) {
                moveY((walker.vy * dt) / steps);
            }
        }
    }

    // How high a jump goes depends only on its strength, so the same jump
    // from a ledge ends higher up and can reach the top. Even a tap hops.
    function jump(level) {
        const rise = innerHeight * MAX_RISE * (0.15 + 0.85 * level);
        Object.assign(walker, {
            vx: walker.facing * (60 + 240 * level),
            vy: -Math.sqrt(2 * GRAVITY * rise),
            on: null,
            pause: 0,
        });
        hideHint();
    }

    // Faces the walker the other way; in the air, it flies that way too.
    function turn(facing) {
        walker.facing = facing;
        if (!walker.on) {
            walker.vx = facing * Math.abs(walker.vx);
        }
        hideHint();
    }

    function chargeLevel(now) {
        if (charge?.from === "key") {
            return clamp((now - charge.since) / MAX_HOLD_MS, 0, 1);
        }
        return charge ? charge.level : null;
    }

    function release() {
        const level = chargeLevel(performance.now());
        charge = null;
        jump(level);
    }

    function dropCharge(from) {
        if (charge?.from === from) {
            charge = null;
        }
    }

    function frameName() {
        if (!walker.on) {
            return "air";
        }
        if (walker.pause > 0) {
            return "crouch";
        }
        return Math.floor(walker.x / (3 * SCALE)) % 2 ? "walk2" : "walk1"; // a step every 3 sprite pixels
    }

    function render(level) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (level !== null) {
            ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
            ctx.fillRect(0, 0, canvas.width, pixel);
            ctx.fillStyle = BAR_COLOR;
            ctx.fillRect(0, 0, Math.round(level * canvas.width), pixel);
        }
        FRAMES[frameName()].forEach((row, r) => {
            [...row].forEach((code, c) => {
                if (PALETTE[code]) {
                    const column = 1 + (walker.facing > 0 ? c : SPRITE_W - 1 - c);
                    ctx.fillStyle = PALETTE[code];
                    ctx.fillRect(column * pixel, (GRID_H - SPRITE_H + r) * pixel, pixel, pixel);
                }
            });
        });
        // Snap to whole device pixels so the art stays crisp while moving.
        const snap = (px) => Math.round(px * dpr) / dpr;
        const left = snap(walker.x - canvas.width / dpr / 2);
        const top = snap(walker.y - canvas.height / dpr);
        canvas.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    }

    // The hint is a small label tethered above the walker's visible head. It
    // eases height changes, glides after large drops, and treats page text as
    // solid: it rests against text edges, lifts over text when following
    // sideways, and steps around a line when the walker has moved past it.
    function hintBounds() {
        const left = HINT_MARGIN;
        return {
            left,
            right: Math.max(left, floor.right - hintSize.width - HINT_MARGIN),
            top: 4, // a smaller inset than the sides
        };
    }

    function hintTarget() {
        const { left, right, top } = hintBounds();
        const head = walker.y - (SPRITE_H - FRAME_TOP[frameName()]) * spritePixel();
        return {
            left: clamp(walker.x - hintSize.width / 2, left, right),
            top: Math.max(top, head - hintSize.height - HINT_GAP),
        };
    }

    // Page text, grown by HINT_GAP so every check below is a plain overlap.
    function hintObstacles() {
        return lines
            .filter((line) => line.right > 0 && line.left < floor.right && line.bottom > 0 && line.top < floor.top)
            .map((line) => ({
                left: line.left - HINT_GAP,
                right: line.right + HINT_GAP,
                top: line.top - HINT_GAP,
                bottom: line.bottom + HINT_GAP,
            }));
    }

    const hintRect = ({ left, top }) => ({
        left,
        right: left + hintSize.width,
        top,
        bottom: top + hintSize.height,
    });

    const rectsOverlap = (a, b) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    function hintClearAt(position, obstacles) {
        const bounds = hintBounds();
        const rect = hintRect(position);
        return (
            position.left >= bounds.left &&
            position.left <= bounds.right &&
            position.top >= bounds.top &&
            obstacles.every((line) => !rectsOverlap(rect, line))
        );
    }

    // Finds a safe place near `position` when the hint cannot move there directly.
    function nearestClearHint(position, obstacles) {
        const { width, height } = hintSize;
        const bounds = hintBounds();
        const lefts = new Set([position.left, bounds.left, bounds.right]);
        const tops = new Set([position.top, bounds.top]);

        for (const line of obstacles) {
            lefts.add(clamp(line.left - width, bounds.left, bounds.right));
            lefts.add(clamp(line.right, bounds.left, bounds.right));
            tops.add(line.top - height);
            tops.add(line.bottom);
        }

        // Stay at or above the desired spot, so moving text cannot send the
        // hint down past the walker.
        let best = null;
        let bestDistance = Infinity;
        for (const left of lefts) {
            for (const top of tops) {
                if (top > position.top) {
                    continue;
                }
                const candidate = { left, top };
                if (!hintClearAt(candidate, obstacles)) {
                    continue;
                }
                const distance = (left - position.left) ** 2 + (top - position.top) ** 2;
                if (distance < bestDistance) {
                    best = candidate;
                    bestDistance = distance;
                }
            }
        }
        return best;
    }

    // When sideways movement is blocked, find a clear height just above the text.
    function hintOverpass(position, target, obstacles, stop) {
        const { width, height } = hintSize;
        const bounds = hintBounds();
        const movingLeft = target.left < position.left;
        const blockers = obstacles.filter((line) => {
            const overlapsHeight = line.bottom > position.top && line.top < position.top + height;
            // Once the target is below the line, normal descent can pass under it.
            const targetAboveBottom = target.top < line.bottom;
            const edge = movingLeft ? line.right : line.left - width;
            return overlapsHeight && targetAboveBottom && Math.abs(edge - stop) < EPS;
        });
        if (!blockers.length) {
            return null;
        }

        const top = Math.min(...blockers.map((line) => line.top - height));
        if (top < bounds.top) {
            return null;
        }
        const raised = { left: position.left, top };
        const reachable = moveHintAxis(position, raised, "y", obstacles);
        return Math.abs(reachable.top - top) < EPS ? raised : null;
    }

    // The nearest side of a line that blocks the hint but leaves room below it.
    function hintDetour(position, target, obstacles) {
        const { width, height } = hintSize;
        const bounds = hintBounds();
        const sides = new Set();

        for (const line of obstacles) {
            const blocking =
                position.top + height <= line.top &&
                target.top >= line.bottom &&
                position.left < line.right &&
                position.left + width > line.left;
            if (blocking) {
                sides.add(clamp(line.left - width, bounds.left, bounds.right));
                sides.add(clamp(line.right, bounds.left, bounds.right));
            }
        }

        const reachable = (left) => {
            const side = { left, top: position.top };
            return (
                Math.abs(moveHintAxis(position, side, "x", obstacles).left - side.left) < EPS &&
                moveHintAxis(side, target, "y", obstacles).top > position.top
            );
        };
        const candidates = [...sides].filter((left) => left !== position.left && reachable(left));
        candidates.sort(
            (a, b) =>
                Math.abs(a - position.left) - Math.abs(b - position.left) ||
                Math.abs(a - target.left) - Math.abs(b - target.left),
        );
        return candidates[0] ?? null;
    }

    // Moves along one axis until it reaches the target or the first text edge.
    function moveHintAxis(position, target, axis, obstacles, maxDistance = Infinity) {
        const horizontal = axis === "x";
        const key = horizontal ? "left" : "top";
        const start = position[key];
        const end = start + clamp(target[key] - start, -maxDistance, maxDistance);
        if (start === end) {
            return position;
        }

        const forward = end > start;
        const size = horizontal ? hintSize.width : hintSize.height;
        const crossStart = horizontal ? position.top : position.left;
        const crossSize = horizontal ? hintSize.height : hintSize.width;
        let next = end;

        for (const line of obstacles) {
            const crossNear = horizontal ? line.top : line.left;
            const crossFar = horizontal ? line.bottom : line.right;
            if (crossStart + crossSize <= crossNear || crossStart >= crossFar) {
                continue;
            }

            const near = horizontal ? line.left : line.top;
            const far = horizontal ? line.right : line.bottom;
            const edge = forward ? near - size : far;
            if (forward && start <= edge && end > edge) {
                next = Math.min(next, edge);
            } else if (!forward && start >= edge && end < edge) {
                next = Math.max(next, edge);
            }
        }
        return { ...position, [key]: next };
    }

    // Follow height, capping large descents so the label glides down.
    function moveHintHeight(position, target, obstacles, dt) {
        const limit = target.top > position.top ? HINT_DESCENT_SPEED * dt : Infinity;
        return moveHintAxis(position, target, "y", obstacles, limit);
    }

    // Move sideways first: a hint lifted over text must clear it before the
    // normal target height pulls it back down. Then follow height, detouring
    // only when text blocks a descent.
    function moveHint(position, target, obstacles, dt) {
        const horizontal = moveHintAxis(position, target, "x", obstacles);
        if (Math.abs(horizontal.left - target.left) >= EPS) {
            const raised = hintOverpass(position, target, obstacles, horizontal.left);
            if (raised) {
                return moveHintAxis(position, raised, "y", obstacles, HINT_DETOUR_SPEED * dt);
            }
            return moveHintHeight(horizontal, target, obstacles, dt);
        }

        const vertical = moveHintHeight(horizontal, target, obstacles, dt);
        const blocked = vertical.top === horizontal.top && target.top !== horizontal.top;
        if (!blocked) {
            return vertical;
        }

        const side = hintDetour(horizontal, target, obstacles);
        if (side !== null) {
            const step = { left: side, top: horizontal.top };
            return moveHintAxis(horizontal, step, "x", obstacles, HINT_DETOUR_SPEED * dt);
        }
        return vertical;
    }

    function updateHint(dt) {
        if (hintState === "waiting" && walker.on) {
            document.body.appendChild(hint);
            // Reading the size also applies the hidden style, so showing fades in.
            hintSize = { width: hint.offsetWidth, height: hint.offsetHeight };
            hint.classList.add("shown");
            hintState = "shown";
            setTimeout(hideHint, HINT_MS);
        }

        if (!hint.isConnected) {
            return;
        }

        const target = hintTarget();
        const obstacles = hintObstacles();
        if (!hintPosition || !hintClearAt(hintPosition, obstacles)) {
            hintPosition = nearestClearHint(target, obstacles);
        }
        if (hintPosition) {
            const ease = 1 - Math.exp(-dt / HINT_FOLLOW_TIME);
            const top = hintPosition.top + (target.top - hintPosition.top) * ease;
            const moved = moveHint(hintPosition, { ...target, top }, obstacles, dt);
            hintPosition = hintClearAt(moved, obstacles) ? moved : nearestClearHint(moved, obstacles);
        }

        hint.style.visibility = hintPosition ? "" : "hidden";
        if (hintPosition) {
            const { left, top } = hintPosition;
            hint.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        }
    }

    function hideHint() {
        if (hintState === "shown") {
            hint.classList.remove("shown");
            setTimeout(() => hint.remove(), 600);
        }
        hintState = "gone";
    }

    function tick(now) {
        measure();
        const dt = lastTime === null ? 0 : Math.min(0.05, (now - lastTime) / 1000);
        lastTime = now;
        step(dt);
        render(chargeLevel(now));
        updateHint(dt);
        requestAnimationFrame(tick);
    }

    function onKeyDown(event) {
        if (event.ctrlKey || event.metaKey || event.altKey) {
            return;
        }
        if (event.code === "Space") {
            event.preventDefault();
            if (!event.repeat && !charge) {
                charge = { from: "key", since: performance.now() };
            }
        } else if (event.code === "ArrowLeft" || event.code === "ArrowRight") {
            event.preventDefault();
            turn(event.code === "ArrowLeft" ? -1 : 1);
        }
    }

    function onKeyUp(event) {
        if (event.code === "Space" && charge?.from === "key") {
            release();
        }
    }

    function onTouchStart(event) {
        dropCharge("touch");
        const touch = event.touches.length === 1 ? event.touches[0] : null;
        touchStart = touch && { x: touch.clientX, y: touch.clientY };
    }

    function onTouchMove(event) {
        if (!touchStart) {
            return;
        }
        if (event.touches.length !== 1) {
            touchStart = null;
            dropCharge("touch");
            return;
        }
        const pull = event.touches[0].clientY - touchStart.y;
        const sideways = Math.abs(event.touches[0].clientX - touchStart.x);
        if (pull > 0 && event.cancelable) {
            // Keep the browser from treating the pull as pull-to-refresh.
            event.preventDefault();
        }
        // Mostly downward is a pull; mostly sideways is a swipe.
        if (pull > TOUCH_SLOP && pull > sideways) {
            const level = Math.min(1, (pull - TOUCH_SLOP) / (innerHeight * FULL_PULL));
            charge = { from: "touch", level };
        } else {
            dropCharge("touch");
        }
    }

    function onTouchEnd(event) {
        const start = touchStart;
        touchStart = null;
        if (charge?.from === "touch") {
            release();
            return;
        }
        const touch = event.changedTouches[0];
        const dx = start && touch ? touch.clientX - start.x : 0;
        if (Math.abs(dx) > TOUCH_SLOP && Math.abs(dx) > Math.abs(touch.clientY - start.y)) {
            turn(Math.sign(dx));
        }
    }

    function cancelInput() {
        charge = null;
        touchStart = null;
    }

    function spawn() {
        document.body.appendChild(canvas);
        measure();
        walker.x = HALF_WIDTH + Math.random() * Math.max(0, floor.right - 2 * HALF_WIDTH);
        walker.facing = Math.random() < 0.5 ? -1 : 1;
        render(null);

        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("keyup", onKeyUp);
        document.addEventListener("touchstart", onTouchStart, { passive: true });
        document.addEventListener("touchmove", onTouchMove, { passive: false });
        document.addEventListener("touchend", onTouchEnd);
        document.addEventListener("touchcancel", cancelInput);
        window.addEventListener("blur", cancelInput);
        requestAnimationFrame(tick);
    }

    setTimeout(spawn, SPAWN_DELAY_MS);
})();
