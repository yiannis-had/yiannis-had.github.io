/*
 * The config pages' snippets: a button that opens and closes each one, and a
 * button that copies its text.
 */
(function () {
    "use strict";

    const RESULT_MS = 1500; // how long the copy button says what happened

    function setUpToggle(toggle, body) {
        const show = () => {
            const open = body.classList.contains("open");
            toggle.textContent = open ? "▼" : "▶";
            toggle.setAttribute("aria-expanded", open);
        };
        toggle.setAttribute("aria-controls", body.id);
        toggle.addEventListener("click", () => {
            body.classList.toggle("open");
            show();
        });
        show();
    }

    function setUpCopy(button, body) {
        button.setAttribute("aria-live", "polite");
        button.addEventListener("click", async () => {
            button.disabled = true;
            try {
                await navigator.clipboard.writeText(body.textContent);
                button.textContent = "Copied!";
                button.classList.add("copied");
            } catch {
                button.textContent = "Copy failed";
            }
            setTimeout(() => {
                button.textContent = "Copy";
                button.classList.remove("copied");
                button.disabled = false;
            }, RESULT_MS);
        });
    }

    document.querySelectorAll(".snippet-section").forEach((section, index) => {
        const body = section.querySelector(".snippet-body");
        body.id = `snippet-${index}`;
        setUpToggle(section.querySelector(".toggle-btn"), body);
        setUpCopy(section.querySelector(".copy-btn"), body);
    });
})();
