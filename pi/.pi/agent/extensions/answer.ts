/**
 * Q&A extraction hook - extracts questions from assistant responses
 *
 * Custom interactive TUI for answering questions.
 *
 * Based on https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/answer.ts
 *
 * Demonstrates the "prompt generator" pattern with custom TUI:
 * 1. After Pi settles, check likely questions silently; /answer and Ctrl+. also work
 * 2. Shows a spinner while extracting questions as structured JSON
 * 3. Presents an interactive TUI to navigate and answer questions
 * 4. Submits the compiled answers when done
 */

import { type Api, type Model, parseJsonWithRepair, type UserMessage } from "@earendil-works/pi-ai";
import {
    BorderedLoader,
    type ExtensionAPI,
    type ExtensionContext,
    type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import {
    type Component,
    Editor,
    type EditorTheme,
    type Focusable,
    Key,
    matchesKey,
    truncateToWidth,
    type TUI,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

// Structured output format for question extraction
interface ExtractedQuestion {
    question: string;
    context?: string;
}

interface ExtractionResult {
    questions: ExtractedQuestion[];
}

type ExtractionOutcome =
    | { status: "ok"; result: ExtractionResult }
    | { status: "cancelled" }
    | { status: "error"; message: string };

const SYSTEM_PROMPT = `You are a question extractor. Given text from a conversation, extract any questions that need answering.

Output a JSON object with this structure:
{
  "questions": [
    {
      "question": "The question text",
      "context": "Optional context that helps answer the question"
    }
  ]
}

Rules:
- Extract only outstanding questions or requests for a decision addressed to the user
- Ignore rhetorical, quoted, example, and already answered questions; do not invent follow-ups
- Keep questions in the order they appeared
- Be concise with question text
- Include context only when it provides essential information for answering
- If no questions are found, return {"questions": []}

Example output:
{
  "questions": [
    {
      "question": "What is your preferred database?",
      "context": "We can only configure MySQL and PostgreSQL because of what is implemented."
    },
    {
      "question": "Should we use TypeScript or JavaScript?"
    }
  ]
}`;

const CODEX_MODEL_IDS = ["gpt-5.4-mini", "gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.3-codex"];
const COPILOT_LUNA_MODEL_IDS = ["gpt-6-luna", "gpt-5.6-luna"];

async function isModelUsable(model: Model<Api>, modelRegistry: ModelRegistry): Promise<boolean> {
    if (!modelRegistry.hasConfiguredAuth(model)) {
        return false;
    }
    try {
        const auth = await modelRegistry.getProviderAuth(model.provider);
        return auth !== undefined;
    } catch {
        return false;
    }
}

/**
 * Prefer a fast configured Codex model for extraction, then GitHub Copilot
 * gpt-luna, then the current model.
 */
async function selectExtractionModel(
    currentModel: Model<Api>,
    modelRegistry: ModelRegistry,
    sameProviderOnly: boolean,
): Promise<Model<Api>> {
    for (const modelId of sameProviderOnly && currentModel.provider !== "openai-codex" ? [] : CODEX_MODEL_IDS) {
        const codexModel = modelRegistry.find("openai-codex", modelId);
        if (codexModel && (await isModelUsable(codexModel, modelRegistry))) {
            return codexModel;
        }
    }

    for (const modelId of sameProviderOnly && currentModel.provider !== "github-copilot" ? [] : COPILOT_LUNA_MODEL_IDS) {
        const lunaModel = modelRegistry.find("github-copilot", modelId);
        if (lunaModel && (await isModelUsable(lunaModel, modelRegistry))) {
            return lunaModel;
        }
    }

    return currentModel;
}

function toExtractedQuestion(value: unknown): ExtractedQuestion | null {
    if (typeof value !== "object" || value === null) {
        return null;
    }
    const record = value as Record<string, unknown>;
    const question = record.question;
    const context = record.context;
    if (typeof question !== "string") {
        return null;
    }
    if (context !== undefined && context !== null && typeof context !== "string") {
        return null;
    }
    return typeof context === "string" && context.length > 0 ? { question, context } : { question };
}

function toExtractionResult(value: unknown): ExtractionResult | null {
    if (typeof value !== "object" || value === null) {
        return null;
    }
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.questions)) {
        return null;
    }
    const questions: ExtractedQuestion[] = [];
    for (const question of record.questions) {
        const extractedQuestion = toExtractedQuestion(question);
        if (!extractedQuestion) {
            return null;
        }
        questions.push(extractedQuestion);
    }
    return { questions };
}

/**
 * Parse the JSON response from the LLM.
 */
function parseExtractionResult(text: string): ExtractionResult | null {
    const candidates: string[] = [];
    const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) {
        candidates.push(jsonMatch[1].trim());
    }

    const trimmed = text.trim();
    candidates.push(trimmed);

    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }

    for (const candidate of candidates) {
        try {
            const result = toExtractionResult(parseJsonWithRepair<unknown>(candidate));
            if (result) {
                return result;
            }
        } catch {
            // Try the next candidate.
        }
    }

    return null;
}

/**
 * Interactive Q&A component for answering extracted questions
 */
class QnAComponent implements Component, Focusable {
    private questions: ExtractedQuestion[];
    private answers: string[];
    private currentIndex: number = 0;
    private editor: Editor;
    private tui: TUI;
    private onDone: (result: string | null) => void;
    private showingConfirmation: boolean = false;
    private _focused: boolean = false;

    // Cache
    private cachedWidth?: number;
    private cachedLines?: string[];

    // Colors - using proper reset sequences
    private dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
    private bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
    private cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
    private green = (s: string) => `\x1b[32m${s}\x1b[0m`;
    private yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
    private gray = (s: string) => `\x1b[90m${s}\x1b[0m`;

    get focused(): boolean {
        return this._focused;
    }

    set focused(value: boolean) {
        this._focused = value;
        this.editor.focused = value && !this.showingConfirmation;
    }

    constructor(
        questions: ExtractedQuestion[],
        tui: TUI,
        onDone: (result: string | null) => void,
    ) {
        this.questions = questions;
        this.answers = questions.map(() => "");
        this.tui = tui;
        this.onDone = onDone;

        // Create a minimal theme for the editor
        const editorTheme: EditorTheme = {
            borderColor: this.dim,
            selectList: {
                selectedPrefix: this.cyan,
                selectedText: (s: string) => `\x1b[44m${s}\x1b[0m`,
                description: this.gray,
                scrollInfo: this.dim,
                noMatch: this.yellow,
            },
        };

        this.editor = new Editor(tui, editorTheme);
        // Disable the editor's built-in submit (which clears the editor)
        // We'll handle Enter ourselves to preserve the text
        this.editor.disableSubmit = true;
        this.editor.onChange = () => {
            this.invalidate();
            this.tui.requestRender();
        };
    }

    private allQuestionsAnswered(): boolean {
        this.saveCurrentAnswer();
        return this.answers.every((a) => (a?.trim() || "").length > 0);
    }

    private saveCurrentAnswer(): void {
        this.answers[this.currentIndex] = this.editor.getText();
    }

    private navigateTo(index: number): void {
        if (index < 0 || index >= this.questions.length) return;
        this.saveCurrentAnswer();
        this.currentIndex = index;
        this.editor.setText(this.answers[index] || "");
        this.invalidate();
    }

    private setConfirmation(showing: boolean): void {
        this.showingConfirmation = showing;
        this.editor.focused = this._focused && !showing;
    }

    private submit(): void {
        this.saveCurrentAnswer();

        // Build the response text
        const parts: string[] = [];
        for (let i = 0; i < this.questions.length; i++) {
            const q = this.questions[i];
            const a = this.answers[i]?.trim() || "(no answer)";
            parts.push(`Q: ${q.question}`);
            if (q.context) {
                parts.push(`> ${q.context}`);
            }
            parts.push(`A: ${a}`);
            parts.push("");
        }

        this.onDone(parts.join("\n").trim());
    }

    private cancel(): void {
        this.onDone(null);
    }

    invalidate(): void {
        this.cachedWidth = undefined;
        this.cachedLines = undefined;
    }

    handleInput(data: string): void {
        // Handle confirmation dialog
        if (this.showingConfirmation) {
            if (matchesKey(data, Key.enter) || data.toLowerCase() === "y") {
                this.submit();
                return;
            }
            if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || data.toLowerCase() === "n") {
                this.setConfirmation(false);
                this.invalidate();
                this.tui.requestRender();
                return;
            }
            return;
        }

        // Global navigation and commands
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
            this.cancel();
            return;
        }

        // Tab / Shift+Tab for navigation
        if (matchesKey(data, Key.tab)) {
            if (this.currentIndex < this.questions.length - 1) {
                this.navigateTo(this.currentIndex + 1);
                this.tui.requestRender();
            }
            return;
        }
        if (matchesKey(data, Key.shift("tab"))) {
            if (this.currentIndex > 0) {
                this.navigateTo(this.currentIndex - 1);
                this.tui.requestRender();
            }
            return;
        }

        // Arrow up/down for question navigation when editor is empty
        // (Editor handles its own cursor navigation when there's content)
        if (matchesKey(data, Key.up) && this.editor.getText() === "") {
            if (this.currentIndex > 0) {
                this.navigateTo(this.currentIndex - 1);
                this.tui.requestRender();
                return;
            }
        }
        if (matchesKey(data, Key.down) && this.editor.getText() === "") {
            if (this.currentIndex < this.questions.length - 1) {
                this.navigateTo(this.currentIndex + 1);
                this.tui.requestRender();
                return;
            }
        }

        // Handle Enter ourselves (editor's submit is disabled)
        // Plain Enter moves to next question or shows confirmation on last question
        // Shift+Enter adds a newline (handled by editor)
        if (matchesKey(data, Key.enter) && !matchesKey(data, Key.shift("enter"))) {
            this.saveCurrentAnswer();
            if (this.currentIndex < this.questions.length - 1) {
                this.navigateTo(this.currentIndex + 1);
            } else {
                // On last question - show confirmation
                this.setConfirmation(true);
            }
            this.invalidate();
            this.tui.requestRender();
            return;
        }

        // Pass to editor
        this.editor.handleInput(data);
        this.invalidate();
        this.tui.requestRender();
    }

    render(width: number): string[] {
        if (this.cachedLines && this.cachedWidth === width) {
            return this.cachedLines;
        }

        const lines: string[] = [];
        const boxWidth = Math.max(12, Math.min(width - 4, 120)); // Allow wider box
        const contentWidth = Math.max(1, boxWidth - 4); // 2 chars padding on each side

        // Helper to create horizontal lines (dim the whole thing at once)
        const horizontalLine = (count: number) => "─".repeat(Math.max(0, count));

        // Helper to create a box line
        const boxLine = (content: string, leftPad: number = 2): string => {
            const paddedContent = " ".repeat(leftPad) + content;
            const contentLen = visibleWidth(paddedContent);
            const rightPad = Math.max(0, boxWidth - contentLen - 2);
            return this.dim("│") + paddedContent + " ".repeat(rightPad) + this.dim("│");
        };

        const emptyBoxLine = (): string => {
            return this.dim("│") + " ".repeat(Math.max(0, boxWidth - 2)) + this.dim("│");
        };

        const padToWidth = (line: string): string => {
            const truncated = truncateToWidth(line, width);
            const len = visibleWidth(truncated);
            return truncated + " ".repeat(Math.max(0, width - len));
        };

        // Title
        lines.push(padToWidth(this.dim("╭" + horizontalLine(boxWidth - 2) + "╮")));
        const title = `${this.bold(this.cyan("Questions"))} ${this.dim(`(${this.currentIndex + 1}/${this.questions.length})`)}`;
        lines.push(padToWidth(boxLine(title)));
        lines.push(padToWidth(this.dim("├" + horizontalLine(boxWidth - 2) + "┤")));

        // Progress indicator
        const progressParts: string[] = [];
        for (let i = 0; i < this.questions.length; i++) {
            const answered = (this.answers[i]?.trim() || "").length > 0;
            const current = i === this.currentIndex;
            if (current) {
                progressParts.push(this.cyan("●"));
            } else if (answered) {
                progressParts.push(this.green("●"));
            } else {
                progressParts.push(this.dim("○"));
            }
        }
        lines.push(padToWidth(boxLine(progressParts.join(" "))));
        lines.push(padToWidth(emptyBoxLine()));

        // Current question
        const q = this.questions[this.currentIndex];
        const questionText = `${this.bold("Q:")} ${q.question}`;
        const wrappedQuestion = wrapTextWithAnsi(questionText, contentWidth);
        for (const line of wrappedQuestion) {
            lines.push(padToWidth(boxLine(line)));
        }

        // Context if present
        if (q.context) {
            lines.push(padToWidth(emptyBoxLine()));
            const contextText = this.gray(`> ${q.context}`);
            const wrappedContext = wrapTextWithAnsi(contextText, Math.max(1, contentWidth - 2));
            for (const line of wrappedContext) {
                lines.push(padToWidth(boxLine(line)));
            }
        }

        lines.push(padToWidth(emptyBoxLine()));

        // Render the editor component (multi-line input) with padding
        // Skip the first and last lines (editor's own border lines)
        const answerPrefix = this.bold("A: ");
        const editorWidth = Math.max(1, contentWidth - 4 - 3); // Extra padding + space for "A: "
        const editorLines = this.editor.render(editorWidth);
        for (let i = 1; i < editorLines.length - 1; i++) {
            if (i === 1) {
                // First content line gets the "A: " prefix
                lines.push(padToWidth(boxLine(answerPrefix + editorLines[i])));
            } else {
                // Subsequent lines get padding to align with the first line
                lines.push(padToWidth(boxLine("   " + editorLines[i])));
            }
        }

        lines.push(padToWidth(emptyBoxLine()));

        // Confirmation dialog or footer with controls
        if (this.showingConfirmation) {
            lines.push(padToWidth(this.dim("├" + horizontalLine(boxWidth - 2) + "┤")));
            const confirmMsg = `${this.yellow("Submit all answers?")} ${this.dim("(Enter/y to confirm, Esc/n to cancel)")}`;
            lines.push(padToWidth(boxLine(truncateToWidth(confirmMsg, contentWidth))));
        } else {
            lines.push(padToWidth(this.dim("├" + horizontalLine(boxWidth - 2) + "┤")));
            const controls = `${this.dim("Tab/Enter")} next · ${this.dim("Shift+Tab")} prev · ${this.dim("Shift+Enter")} newline · ${this.dim("Esc")} cancel`;
            lines.push(padToWidth(boxLine(truncateToWidth(controls, contentWidth))));
        }
        lines.push(padToWidth(this.dim("╰" + horizontalLine(boxWidth - 2) + "╯")));

        this.cachedWidth = width;
        this.cachedLines = lines;
        return lines;
    }
}

function likelyAsksForInput(text: string): boolean {
    // Cheap prefilter, not the decision to show the form. Ignore code and quotes.
    const prose = text.replace(/^\s{0,3}(`{3,}|~{3,}).*?^\s{0,3}\1[^\n]*(?:\n|$)/gms, "")
        .replace(/^\s*>[^\n]*|`[^`\n]*`/gm, "");
    return /[?？]|\b(?:let me know|please (?:choose|confirm|specify|select|provide|tell me)|which (?:one|option)|would you (?:like|prefer))\b/i.test(prose);
}

async function extractQuestions(ctx: ExtensionContext, model: Model<Api>, text: string, signal: AbortSignal): Promise<ExtractionOutcome> {
    try {
        const message: UserMessage = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
        const response = await ctx.modelRegistry.complete(model, { systemPrompt: SYSTEM_PROMPT, messages: [message] }, { signal });
        if (signal.aborted || response.stopReason === "aborted") return { status: "cancelled" };
        if (response.stopReason === "error") return { status: "error", message: response.errorMessage ?? "question extraction failed" };
        const result = parseExtractionResult(response.content.filter(c => c.type === "text").map(c => c.text).join("\n"));
        return result ? { status: "ok", result } : { status: "error", message: "question extraction returned invalid JSON" };
    } catch (error) {
        return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }
}

export default function (pi: ExtensionAPI) {
    let autoEnabled = true;
    let checkedId: string | undefined;
    let active: AbortController | undefined;

    const answerHandler = async (ctx: ExtensionContext, automatic = false) => {
        if (ctx.mode !== "tui" || !ctx.model) {
            if (!automatic) ctx.ui.notify("Answer requires interactive mode and a selected model", "error");
            return;
        }
        if (active) {
            if (!automatic) ctx.ui.notify("Answer is already checking or showing questions", "info");
            return;
        }
        const ready = () => ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText();
        if (automatic && !ready()) return;
        const branch = ctx.sessionManager.getBranch();
        const entry = branch.findLast(e => e.type === "message" && (automatic || e.message.role === "assistant"));
        if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "stop") {
            if (!automatic) ctx.ui.notify("No completed assistant reply to extract questions from", "info");
            return;
        }
        const text = entry.message.content.filter(c => c.type === "text").map(c => c.text).join("\n");
        if (automatic && (checkedId === entry.id || !likelyAsksForInput(text))) return;
        checkedId = entry.id;

        const request = new AbortController();
        active = request;
        const leaf = ctx.sessionManager.getLeafId();
        const current = () => !request.signal.aborted && leaf === ctx.sessionManager.getLeafId();
        try {
            // An automatic check must not silently forward a work reply to another provider.
            const model = await selectExtractionModel(ctx.model, ctx.modelRegistry, automatic);
            if (!current()) return;
            const outcome = automatic
                ? await extractQuestions(ctx, model, text, AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]))
                : await ctx.ui.custom<ExtractionOutcome>((tui, theme, _kb, done) => {
                    const loader = new BorderedLoader(tui, theme, `Extracting questions using ${model.id}...`);
                    loader.onAbort = () => done({ status: "cancelled" });
                    void extractQuestions(ctx, model, text, AbortSignal.any([request.signal, loader.signal])).then(done);
                    return loader;
                });
            if (!current() || (automatic && !ready())) return;
            if (outcome.status !== "ok" || !outcome.result.questions.length) {
                if (!automatic) {
                    if (outcome.status === "error") ctx.ui.notify(`Question extraction failed: ${outcome.message}`, "error");
                    else ctx.ui.notify(outcome.status === "cancelled" ? "Cancelled" : "No questions found in the last message", "info");
                }
                return;
            }

            const answers = await ctx.ui.custom<string | null>((tui, _theme, _kb, done) => {
                request.signal.addEventListener("abort", () => done(null), { once: true });
                return new QnAComponent(outcome.result.questions, tui, done);
            }, { blocked: { kind: "question", message: "Answering extracted questions" } });
            if (answers !== null && current()) {
                pi.sendMessage({
                    customType: "answers", content: "I answered your questions in the following way:\n\n" + answers, display: true,
                }, { triggerTurn: true });
            }
        } finally {
            if (active === request) active = undefined;
        }
    };

    // Don't hold up settled notifications, queue processing, or starting the next turn.
    pi.on("agent_settled", (event, ctx) => {
        if (autoEnabled && !event.aborted) void answerHandler(ctx, true).catch(() => { /* /answer allows a manual retry */ });
    });
    const invalidate = () => { active?.abort(); active = undefined; };
    pi.on("agent_start", invalidate);
    pi.on("session_tree", invalidate);
    pi.on("session_shutdown", invalidate);

    pi.registerCommand("answer", {
        description: "Answer questions from the last reply, or /answer auto on|off for this session",
        handler: async (args, ctx) => {
            const arg = args.trim();
            if (!arg) return answerHandler(ctx);
            if (arg === "auto on" || arg === "auto off") {
                autoEnabled = arg === "auto on";
                if (!autoEnabled) invalidate();
                ctx.ui.notify(`Automatic answer form ${autoEnabled ? "on" : "off"}`, "info");
            } else ctx.ui.notify("Usage: /answer [auto on|off]", "info");
        },
    });
    pi.registerShortcut("ctrl+.", { description: "Extract and answer questions", handler: ctx => answerHandler(ctx) });
}
