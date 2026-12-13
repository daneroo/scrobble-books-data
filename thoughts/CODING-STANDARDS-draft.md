# Coding standards (draft)

Opt-in only. Report suggestions separately. Cite the line and the difficulty.

- Can you tell what a file does from its name and first screen?
- Would you know where to change this behaviour from the file and function
  names?
- **Stepdown Rule** (_Clean Code_). Prefer callers before callees so readers
  move from intent to detail.
- Keep types inline until a name adds meaning, avoids repetition or clarifies
  nesting.
- In an Effect chain, can you tell what each step receives and returns?
- Test one behaviour through the highest practical public interface. Would the
  test catch broken production wiring?
- In user-facing prose, can readers find what to do and what will happen without
  reading through implementation details?
