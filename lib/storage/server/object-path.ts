export function safeObjectPath(path: string) {
  return !Array.from(path).some((character) => {
    const code = character.charCodeAt(0);
    return character === "\\" || code < 32 || code === 127;
  }) &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
