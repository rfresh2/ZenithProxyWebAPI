const STORAGE_KEY = "zenith-web-api-key";
const RECONNECT_DELAY_MS = 1000;

const state = {
    apiKey: "",
    isUnlocked: false,
    nextLogIndex: 0,
    socket: null,
    reconnectHandle: null,
};

const ANSI_COLORS = [
    "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de",
    "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#a6adc8",
];

function indexedColor(index) {
    if (index < 16) {
        return ANSI_COLORS[index];
    }
    if (index < 232) {
        const levels = [0, 95, 135, 175, 215, 255];
        const n = index - 16;
        return `rgb(${levels[Math.floor(n / 36)]}, ${levels[Math.floor(n / 6) % 6]}, ${levels[n % 6]})`;
    }
    if (index <= 255) {
        const gray = 8 + (index - 232) * 10;
        return `rgb(${gray}, ${gray}, ${gray})`;
    }
}

const elements = {
    authView: document.querySelector("#auth-view"),
    consoleView: document.querySelector("#console-view"),
    apiKey: document.querySelector("#api-key"),
    rememberKey: document.querySelector("#remember-key"),
    forgetButton: document.querySelector("#forget-button"),
    authMessage: document.querySelector("#auth-message"),
    consoleStatus: document.querySelector("#console-status"),
    consoleOutput: document.querySelector("#console-output"),
    commandForm: document.querySelector("#command-form"),
    commandInput: document.querySelector("#command-input"),
};

function setUnlocked(unlocked, message = "") {
    state.isUnlocked = unlocked;
    elements.authView.hidden = unlocked;
    elements.consoleView.hidden = !unlocked;
    elements.consoleStatus.textContent = "";
    elements.authMessage.textContent = message;
    elements.authMessage.classList.toggle("error", Boolean(message));
    (unlocked ? elements.commandInput : elements.apiKey).focus();
}

function formatDroppedMessage(baseIndex, previousIndex) {
    const droppedCount = baseIndex - previousIndex;
    return `[older log entries dropped: ${droppedCount}]\n`;
}

function escapeHtml(text) {
    return text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

function applyAnsiCodes(style, codes) {
    for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code === 0) {
            style = {};
        } else if (code === 1 || code === 22) {
            style.bold = code === 1;
        } else if (code === 3 || code === 23) {
            style.italic = code === 3;
        } else if (code === 39 || code === 49) {
            style[code === 39 ? "foreground" : "background"] = null;
        } else if (code === 38 || code === 48) {
            // Consume the entire color sequence, including channels that resemble SGR commands.
            const key = code === 38 ? "foreground" : "background";
            const mode = codes[++i];
            if (mode === 2) {
                const rgb = codes.slice(i + 1, i + 4);
                if (rgb.length === 3 && rgb.every(value => value <= 255)) {
                    style[key] = `rgb(${rgb.join(", ")})`;
                }
                i += 3;
            } else if (mode === 5) {
                style[key] = indexedColor(codes[++i]);
            }
        } else if (code >= 30 && code <= 37) {
            style.foreground = ANSI_COLORS[code - 30];
        } else if (code >= 40 && code <= 47) {
            style.background = ANSI_COLORS[code - 40];
        } else if (code >= 90 && code <= 97) {
            style.foreground = ANSI_COLORS[8 + code - 90];
        } else if (code >= 100 && code <= 107) {
            style.background = ANSI_COLORS[8 + code - 100];
        }
    }
    return style;
}

function renderChunk(text, style) {
    const css = [];
    if (style.bold) css.push("font-weight: bold");
    if (style.italic) css.push("font-style: italic");
    if (style.foreground) css.push(`color: ${style.foreground}`);
    if (style.background) css.push(`background-color: ${style.background}`);
    const escaped = escapeHtml(text);
    return css.length && text ? `<span style="${css.join("; ")}">${escaped}</span>` : escaped;
}

function renderAnsiToHtml(text) {
    let style = {};
    let html = "";
    let lastIndex = 0;
    for (const match of text.matchAll(/\u001b\[([0-9;]*)m/g)) {
        html += renderChunk(text.slice(lastIndex, match.index), style);
        style = applyAnsiCodes(style, match[1].split(";").map(Number));
        lastIndex = match.index + match[0].length;
    }
    return html + renderChunk(text.slice(lastIndex), style);
}

let followOutput = true;

elements.consoleOutput.addEventListener("scroll", () => {
    const output = elements.consoleOutput;
    followOutput = output.scrollHeight - output.scrollTop - output.clientHeight < 16;
});

function scrollToPrompt() {
    followOutput = true;
    elements.consoleOutput.scrollTop = elements.consoleOutput.scrollHeight;
}

window.addEventListener("resize", () => {
    if (followOutput) {
        scrollToPrompt();
    }
});

function appendConsole(text) {
    elements.consoleOutput.insertAdjacentHTML("beforeend", renderAnsiToHtml(text));
    if (followOutput) {
        scrollToPrompt();
    }
}

function syncConsoleFromPayload(payload) {
    state.nextLogIndex = payload.nextIndex;
    const prefix = payload.baseIndex > 0 ? formatDroppedMessage(payload.baseIndex, 0) : "";
    elements.consoleOutput.innerHTML = renderAnsiToHtml(prefix + payload.lines.join(""));
}

function appendLogsFromPayload(payload) {
    if (state.nextLogIndex < payload.baseIndex) {
        appendConsole(formatDroppedMessage(payload.baseIndex, state.nextLogIndex));
    }
    if (payload.lines.length > 0) {
        appendConsole(payload.lines.join(""));
    }
    state.nextLogIndex = payload.nextIndex;
}

function websocketUrl() {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = new URL("/api/ws", `${protocol}//${window.location.host}`);
    url.searchParams.set("token", state.apiKey);
    return url;
}

function closeSocket() {
    if (state.reconnectHandle !== null) {
        window.clearTimeout(state.reconnectHandle);
        state.reconnectHandle = null;
    }
    if (state.socket !== null) {
        state.socket.close();
        state.socket = null;
    }
}

function scheduleReconnect() {
    elements.consoleStatus.textContent = "Reconnecting…";
    if (state.reconnectHandle !== null) {
        return;
    }
    state.reconnectHandle = window.setTimeout(() => {
        state.reconnectHandle = null;
        connectWebSocket();
    }, RECONNECT_DELAY_MS);
}

function handleServerMessage(event) {
    let payload;
    try {
        payload = JSON.parse(event.data);
    } catch {
        appendConsole("[connection error] Server sent an invalid message\n");
        return;
    }

    if (payload.type === "snapshot") {
        syncConsoleFromPayload(payload);
        setUnlocked(true);
        scrollToPrompt();
        if (elements.rememberKey.checked) {
            window.localStorage.setItem(STORAGE_KEY, state.apiKey);
        } else {
            window.localStorage.removeItem(STORAGE_KEY);
        }
        return;
    }
    if (payload.type === "logs") {
        appendLogsFromPayload(payload);
        return;
    }
    if (payload.type === "error") {
        appendConsole(`[command failed] ${payload.reason}\n`);
    }
}

function connectWebSocket() {
    const socket = new WebSocket(websocketUrl());
    state.socket = socket;

    socket.addEventListener("message", event => {
        if (state.socket === socket) {
            handleServerMessage(event);
        }
    });

    socket.addEventListener("close", () => {
        if (state.socket !== socket) {
            return;
        }
        state.socket = null;
        if (!state.isUnlocked) {
            state.apiKey = "";
            setUnlocked(false, "Connection rejected. Check the auth token and server availability.");
            return;
        }
        scheduleReconnect();
    });
}

function unlock(event) {
    event.preventDefault();
    const apiKey = elements.apiKey.value.trim();
    if (!apiKey) {
        setUnlocked(false, "Enter an auth token.");
        return;
    }

    state.apiKey = apiKey;
    state.nextLogIndex = 0;
    closeSocket();
    elements.authMessage.textContent = "Connecting...";
    elements.authMessage.classList.remove("error");
    connectWebSocket();
}

function forgetKey() {
    closeSocket();
    state.apiKey = "";
    state.nextLogIndex = 0;
    elements.apiKey.value = "";
    elements.rememberKey.checked = false;
    window.localStorage.removeItem(STORAGE_KEY);
    elements.forgetButton.hidden = true;
    setUnlocked(false);
}

function sendCommand(event) {
    event.preventDefault();
    if (!state.isUnlocked || state.socket?.readyState !== WebSocket.OPEN) {
        return;
    }

    const command = elements.commandInput.value.trim();
    if (!command) {
        return;
    }

    const requestId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
    state.socket.send(JSON.stringify({ type: "command", requestId, command }));
    if (commandHistory.at(-1) !== command) {
        commandHistory.push(command);
        if (commandHistory.length > 100) {
            commandHistory.shift();
        }
    }
    historyIndex = commandHistory.length;
    elements.commandInput.value = "";
    scrollToPrompt();
}

function loadStoredKey() {
    const storedKey = window.localStorage.getItem(STORAGE_KEY);
    if (!storedKey) {
        return;
    }
    elements.forgetButton.hidden = false;
    elements.apiKey.value = storedKey;
    elements.rememberKey.checked = true;
}

elements.forgetButton.addEventListener("click", forgetKey);
elements.commandForm.addEventListener("submit", sendCommand);
elements.authView.addEventListener("submit", unlock);
elements.consoleView.addEventListener("click", () => {
    if (window.getSelection().isCollapsed) {
        elements.commandInput.focus();
    }
});

const commandHistory = [];
let historyIndex = 0;
let draft = "";

elements.commandInput.addEventListener("keydown", event => {
    if (event.isComposing || !["ArrowUp", "ArrowDown"].includes(event.key)) {
        return;
    }
    event.preventDefault();
    const input = elements.commandInput;
    if (historyIndex === commandHistory.length) {
        draft = input.value;
    }
    const step = event.key === "ArrowUp" ? -1 : 1;
    historyIndex = Math.max(0, Math.min(commandHistory.length, historyIndex + step));
    input.value = commandHistory[historyIndex] ?? draft;
    input.setSelectionRange(input.value.length, input.value.length);
});

loadStoredKey();
