export type Turn = {
  user: string;
  assistant: string;
};

export type Session = {
  turns: Turn[];
};

export type Message = {
  role: "user" | "assistant";
  text: string;
};

export function toSession(messages: Message[]): Session {
  const turns: Turn[] = [];

  for (let i = 0; i < messages.length; i += 2) {
    const user = messages[i];
    const assistant = messages[i + 1];

    if (user?.role !== "user" || assistant?.role !== "assistant") {
      throw new Error("Expected a completed user-assistant turn.");
    }

    turns.push({
      user: user.text,
      assistant: assistant.text,
    });
  }

  if (turns.length === 0) {
    throw new Error("No conversation turns found.");
  }

  return { turns };
}
