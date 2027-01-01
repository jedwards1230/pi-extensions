/**
 * Recognizes messages that Paseo sends to an agent by itself, such as a schedule or a pull request update. They reach
 * omp as if the user had typed them. Paseo ends each one with a tag that gives its kind and the exact length of its
 * text, so exactly that text counts as automatic. Everything else is the user's.
 */
const TAG = /<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>\s*$/;
const GAP = "\n\n";

export interface Received {
  /** What the user wrote. */
  user?: string;
  /** What software sent. */
  notice?: string;
}

export function received(message: string): Received {
  const user: string[] = [];
  const notice: string[] = [];
  let rest = message.trim();
  while (rest !== "") {
    const tag = TAG.exec(rest);
    const attributes = new Map([...(tag?.[1] ?? "").matchAll(/([a-z-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const length = Number(attributes.get("length"));
    const kind = attributes.get("kind");
    const end = (tag?.index ?? 0) - GAP.length;
    const start = end - length;
    const whole = start === 0 || rest[start - 1] === "\n";
    if (!kind || !(length > 0) || !whole || rest.slice(end, tag?.index) !== GAP) {
      user.unshift(rest);
      break;
    }
    (kind === "user-message" ? user : notice).unshift(rest.slice(start, end));
    rest = rest.slice(0, start).trimEnd();
  }
  return {
    ...(user.length > 0 && { user: user.join(GAP) }),
    ...(notice.length > 0 && { notice: notice.join(GAP) }),
  };
}
