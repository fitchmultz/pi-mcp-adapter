import { describe, expect, it } from "vitest";
import { sanitizeRowContent } from "../../mcp-panel-text.ts";
import {
  stripTerminalEscapeSequences,
  TERMINAL_ESCAPE_SEQUENCE,
} from "../../roam/terminal-text.ts";

describe("roam terminal text sanitization", () => {
  it.each([
    ["DCS containing BEL-terminated OSC", "\x1bPfoo\x1b]0;inner\x07still-dcs\x1b\\keep", "keep"],
    ["DCS containing ST-terminated OSC", "\x1bPfoo\x1b]0;inner\x1b\\keep", "keep"],
    ["APC containing ST-terminated OSC", "\x1b_foo\x1b]0;inner\x1b\\keep", "keep"],
    ["PM containing BEL-terminated OSC", "\x1b^foo\x1b]0;inner\x07still-pm\x1b\\keep", "keep"],
    ["SOS containing BEL-terminated OSC", "\x1bXfoo\x1b]0;inner\x07still-sos\x1b\\keep", "keep"],
    ["7-bit OSC terminated by C1 ST", "\x1b]0;title\x9cafter-osc", "after-osc"],
    ["7-bit APC terminated by C1 ST", "\x1b_apc\x9cafter-apc", "after-apc"],
    ["7-bit DCS terminated by C1 ST", "\x1bPdcs\x9cafter-dcs", "after-dcs"],
    ["7-bit PM terminated by C1 ST", "\x1b^pm\x9cafter-pm", "after-pm"],
    ["7-bit SOS terminated by C1 ST", "\x1bXsos\x9cafter-sos", "after-sos"],
    ["8-bit C1 OSC terminated by ST", "\x9d0;title\x9cafter-c1-osc", "after-c1-osc"],
    ["8-bit C1 APC terminated by ST", "\x9fapc\x9cafter-c1-apc", "after-c1-apc"],
    ["8-bit C1 APC terminated by BEL", "\x9fapc\x07after-c1-apc-bel", "after-c1-apc-bel"],
    ["8-bit C1 DCS terminated by ST", "\x90dcs\x9cafter-c1-dcs", "after-c1-dcs"],
    ["8-bit C1 SOS terminated by ST", "\x98sos\x9cafter-c1-sos", "after-c1-sos"],
    ["8-bit C1 PM terminated by ST", "\x9epm\x9cafter-c1-pm", "after-c1-pm"],
    ["8-bit C1 CSI sequences", "\x9b31;1mred\x9b0m", "red"],
    ["7-bit CSI and Fe escape sequences", "\x1b[32mgreen\x1b[0m\x1bMnext", "greennext"],
    ["unterminated 7-bit DCS through EOF", "ok\x1bPunderway", "ok"],
    ["unterminated 8-bit DCS through EOF", "ok\x90underway", "ok"],
  ])("strips %s", (_label, input, expected) => {
    expect(stripTerminalEscapeSequences(input)).toBe(expected);
  });

  it("matches leading CSI escapes and stays compatible with sanitizeRowContent", () => {
    expect("\x1b[2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x1b[2J");
    expect("\x9b2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x9b2J");
    expect(sanitizeRowContent("\x1b[32mok\x1b[0m\x1bPdrop\x9c visible")).toBe(
      "\x1b[32mok\x1b[0m visible",
    );
  });
});
