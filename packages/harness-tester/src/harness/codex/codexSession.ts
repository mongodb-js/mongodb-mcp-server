import type { TuiTest } from "@microsoft/tui-test";
import { parseTuiTranscript } from "./codexParseTuiTranscript.js";
import { isCodexComposerIdle, isCodexElicitation, isCodexTransitional, isCodexWorking } from "./codexTuiMarkers.js";
import { TuiSessionBase, type TuiState } from "../tuiSession.js";
import type { AgentHarnessOptions, ToolCallRecord } from "../types.js";

export type CodexState = TuiState;

export class CodexTuiSession extends TuiSessionBase {
    /**
     * Tool calls seen on any frame of the current turn. Codex collapses a turn's
     * tool activity into a "Worked for <n>s" summary once it completes, so the
     * final transcript alone no longer shows which tools were called.
     *
     * This is best-effort: frames are sampled once per poll, and codex's activity
     * line only names the latest call (`▸ 2 tool calls · Called <tool>`), so a
     * call replaced by another one between two polls is missed. Codex's own
     * session history is stored in internal SQLite tables rather than a stable
     * file format, so it is not read here. Tests that must prove a tool ran
     * should also assert on the server's tool telemetry.
     */
    private readonly turnToolCalls = new Map<string, ToolCallRecord>();

    constructor({
        terminal,
        options,
        onState,
    }: {
        terminal: TuiTest;
        options: AgentHarnessOptions;
        onState?: (state: TuiState) => void;
    }) {
        super({ terminal, options, onState });
    }

    protected get label(): string {
        return "codex";
    }

    protected isWorking(text: string): boolean {
        return isCodexWorking(text);
    }

    protected isComposerIdle(text: string): boolean {
        return isCodexComposerIdle(text);
    }

    protected override isTransitional(text: string): boolean {
        return isCodexTransitional(text);
    }

    protected override isElicitation(text: string): boolean {
        return isCodexElicitation(text);
    }

    /**
     * Codex renders the elicitation as a numbered picker with the cursor on the
     * first option, so navigate to the chosen option before submitting.
     */
    protected override async sendChoice(choice: "confirm" | "decline"): Promise<void> {
        if (choice === "decline") {
            await this.terminal.keyboard.press("Down");
        }
        await this.terminal.keyboard.press("Enter");
    }

    protected override beginTurn(): void {
        this.turnToolCalls.clear();
    }

    protected override observeTurnFrame(delta: string): void {
        for (const toolCall of parseTuiTranscript(delta).toolCalls) {
            const key = `${toolCall.rawName}::${JSON.stringify(toolCall.args ?? null)}`;
            if (!this.turnToolCalls.has(key)) {
                this.turnToolCalls.set(key, toolCall);
            }
        }
    }

    protected extractToolCalls(delta: string): ToolCallRecord[] {
        this.observeTurnFrame(delta);
        return [...this.turnToolCalls.values()];
    }
}
