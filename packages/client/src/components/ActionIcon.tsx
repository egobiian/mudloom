export type ActionKind = 'attack' | 'talk' | 'take' | 'equip' | 'use';

export interface ActionIconProps {
  kind: ActionKind;
  // What the button does to whom ("Attack Cave Rat"), read aloud and shown as
  // the tooltip. The drawing says it to a sighted player; this says it to
  // everybody else.
  label: string;
  // Names a command and nothing more, like every other button in this UI.
  onClick: () => void;
}

// Simple line icons on a 24-unit grid, one stroke width throughout, drawn in
// the colour of the button's text. Inline rather than files: three small
// shapes do not earn an asset pipeline or a dependency.
function Glyph({ kind }: { kind: ActionKind }) {
  switch (kind) {
    case 'attack':
      // A sword, point up and to the left.
      return (
        <>
          <path d="M14.5 17.5 3 6V3h3l11.5 11.5" />
          <path d="M13 19l6-6" />
          <path d="M16 16l4 4" />
          <path d="M19 21l2-2" />
        </>
      );
    case 'talk':
      // A speech bubble.
      return <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />;
    case 'equip':
      // A shield.
      return <path d="M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6z" />;
    case 'use':
      // A flask.
      return (
        <>
          <path d="M9 3h6" />
          <path d="M10 3v6l-5 10a1 1 0 0 0 .9 1.5h12.2A1 1 0 0 0 19 19l-5-10V3" />
          <path d="M7.5 14h9" />
        </>
      );
    case 'take':
      // An arrow dropping into a tray.
      return (
        <>
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M4 20h16" />
        </>
      );
  }
}

// A small square button at the right of a row, for the verb the row's own
// name click does not already say: attack, talk, take, equip, use.
export function ActionIcon({ kind, label, onClick }: ActionIconProps) {
  return (
    <button type="button" className="action-icon" aria-label={label} title={label} onClick={onClick}>
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <Glyph kind={kind} />
      </svg>
    </button>
  );
}

export interface ActionTextProps {
  // The verb as the item proposed it, shown as it is.
  text: string;
  label: string;
  onClick: () => void;
}

// The same button for a verb that has no icon: a world may propose any word,
// and the client draws only the ones it knows. Text in the same mono
// uppercase as the other small controls, so the row still reads as one kind.
export function ActionText({ text, label, onClick }: ActionTextProps) {
  return (
    <button type="button" className="action-icon action-text" aria-label={label} title={label} onClick={onClick}>
      {text}
    </button>
  );
}
