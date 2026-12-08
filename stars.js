/*
 * Paints the home page's backdrop: two tiles of randomly placed stars, handed
 * to .page-home::before and ::after in styles.css, which twinkle and drift
 * them, and a fine grain over the page background, too faint to see, that
 * hides the rings a dark gradient otherwise shows as it steps from one shade
 * to the next.
 */
(function () {
    "use strict";

    const dpr = Math.min(devicePixelRatio || 1, 3);
    const between = ([min, max]) => min + Math.random() * (max - min);
    function canvas(size) {
        const c = document.createElement("canvas");
        c.width = c.height = Math.round(size * dpr);
        return c;
    }

    // A size × size tile of `count` stars, the first `gold` of them warm, stored
    // as a background in the CSS variable `name`.
    function tile(name, size, count, radius, alpha, gold = 0) {
        const c = canvas(size);
        const ctx = c.getContext("2d");
        ctx.scale(dpr, dpr);
        for (let i = 0; i < count; i++) {
            ctx.globalAlpha = between(alpha);
            ctx.fillStyle = i < gold ? "#f1e4be" : "#e2e8f0";
            ctx.beginPath();
            ctx.arc(between([2, size - 2]), between([2, size - 2]), between(radius), 0, 2 * Math.PI);
            ctx.fill();
        }
        document.body.style.setProperty(name, `url(${c.toDataURL()}) 0 0 / ${size}px`);
    }

    // Each device pixel a shade lighter or darker, at random.
    function grain(size) {
        const c = canvas(size);
        const ctx = c.getContext("2d");
        const image = ctx.createImageData(c.width, c.height);
        for (let i = 0; i < image.data.length; i += 4) {
            const light = Math.random() < 0.5;
            image.data.fill(light ? 255 : 0, i, i + 3);
            image.data[i + 3] = Math.random() * (light ? 3 : 12);
        }
        ctx.putImageData(image, 0, 0);
        document.body.style.setProperty("--grain", `url(${c.toDataURL()})`);
        document.body.style.setProperty("--grain-size", `${size}px`);
    }
    tile("--stars", 503, 70, [0.45, 0.8], [0.2, 0.55]);
    tile("--stars-twinkle", 619, 14, [0.7, 1], [0.4, 0.65], 3);
    grain(128);
})();
