import { createSignal, type Component } from "solid-js";
import { formatMixerPan } from "@daw-browser/shared";
import ValueField from "~/components/ui/value-field";
import { ParameterGestureProvider } from "~/components/effects/effect-parameter-interaction";
import { createMixerKnobGesture } from "./mixer-knob-gesture";
import { useMidiMapMode } from "~/context/midi-map-mode";

type MixerPanFieldProps = {
  value: number;
  disabled: boolean;
  automated: boolean;
  automationRange?: { min: number; max: number };
  ariaLabel: string;
  title: string;
  // The pan this field sets, as MIDI Map Mode addresses it: a track ID.
  mapTargetKey: string;
  onSelect: () => void;
  onPreview: (value: number) => void;
  onCommit: (value: number, previousValue: number) => void;
  onCancel: (value: number) => void;
};

// One percent of full pan per step, the resolution of the "25L" text.
const PAN_STEP = 0.01;

const parsePanValue = (text: string) => {
  const normalized = text.trim().toUpperCase();

  if (normalized === "C") return 0;

  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([LR])?$/.exec(normalized);
  const percentage = Number(match?.[1]);

  if (!Number.isFinite(percentage)) return null;

  const side = match?.[2];
  const direction = side === "L" ? -1 : side === "R" ? 1 : Math.sign(percentage);

  return Math.max(-1, Math.min(1, (Math.abs(percentage) / 100) * direction));
};

const MixerPanField: Component<MixerPanFieldProps> = (props) => {
  const mapMode = useMidiMapMode();

  // A preview only sounds: the track keeps its pan until the gesture ends, so the field holds the dragged value itself.
  const [draft, setDraft] = createSignal<number>();
  const shown = () => draft() ?? props.value;

  const gesture = createMixerKnobGesture({
    value: () => props.value,
    onPreview: (value) => {
      setDraft(value);
      props.onPreview(value);
    },
    onCommit: (value, previous) => {
      setDraft(undefined);
      props.onCommit(value, previous);
    },
    onCancel: (previous) => {
      setDraft(undefined);
      props.onCancel(previous);
    },
  });

  return (
    <ParameterGestureProvider owner={gesture.owner}>
      <ValueField
        value={shown()}
        min={-1}
        max={1}
        step={PAN_STEP}
        resetValue={0}
        parseValue={parsePanValue}
        class="w-[76px]"
        disabled={props.disabled}
        automated={props.automated}
        automationRange={props.automationRange}
        ariaLabel={props.ariaLabel}
        title={props.title}
        valueLabel={formatMixerPan(shown())}
        onAutomationSelect={() => {
          if (!mapMode.select({ targetKey: props.mapTargetKey, parameterId: "pan" })) props.onSelect();
        }}
        onValueChange={gesture.change}
      />
    </ParameterGestureProvider>
  );
};

export default MixerPanField;
