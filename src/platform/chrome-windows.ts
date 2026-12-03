/** Keeps privileged prompt access outside native DOM integrations. */
export function confirmChromeAction(owner: Window | null, title: string, message: string): boolean {
  const prompt = Services.prompt as unknown as {
    confirm(parent: Window | null, caption: string, text: string): boolean;
  };
  return prompt.confirm(owner, title, message);
}
