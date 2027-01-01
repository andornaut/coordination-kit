// What the pane of Grok Build shows. Its last line names the keys that do something now.

interface GrokScreen {
  /** The question whether to trust the folder, which takes the place of the conversation. */
  readonly asksTrust: boolean;
  /** A turn runs. */
  readonly busy: boolean;
  /** The prompt holds text that was not sent. */
  readonly draft: boolean;
  /** A question or an approval waits for the user. */
  readonly waits: boolean;
}

/** The lines of a box of Grok start with its bar, which a quote in the conversation lacks. */
const WAITS = /^\s*┃.*(?:\bEnter:submit\b|\([●○]\) No, reject\b)/mu;
const TRUST = /^\s*Do you trust the contents of this directory\?\s*$[\s\S]*^\s*No, quit\s+n\s*$/mu;

export function grokScreen(text: string): GrokScreen {
  const keys = text.trimEnd().split("\n").at(-1)!;
  return {
    asksTrust: TRUST.test(text),
    busy: keys.includes("Ctrl+c:cancel"),
    draft: keys.includes("Enter:send"),
    waits: WAITS.test(text),
  };
}
