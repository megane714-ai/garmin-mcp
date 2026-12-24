// Weight stacks of the gym machines (Senoh combination machines of the municipal gym, "std" stack: 21 levels each).
// The load is not a fixed number of kg per step: the steps get twice as large halfway up the stack. Taken from the person's own gym notebook app
// (published Senoh tables for row / leg curl / leg extension, the others computed from the published maximum load and plate weights).
// With a ladder the weight-up is "the next level" and the top level is the machine's limit, so neither a step size nor a maximum has to be asked.

const plates = (init: number, k: number, small: number, half: number): number[] => {
  let v = 0;
  const a = [init];
  for (let i = 0; i < 20; i++) {
    v += i >= half ? small * 2 : small;
    a.push(Math.round((init + k * v) * 10 + 1e-6) / 10);
  }
  return a;
};

interface Machine {
  /** Matches the exercise name. */
  match: RegExp;
  ladder: number[];
}

const MACHINES: Machine[] = [
  { match: /レッグプレス/, ladder: plates(8, 1, 5, 10) },
  { match: /レッグエクステンション/, ladder: plates(5, 0.5, 2.5, 8) },
  { match: /レッグカール/, ladder: plates(0.5, 0.3, 2.5, 8) },
  { match: /アブダクション/, ladder: plates(2.5, 0.6, 2.5, 12) },
  { match: /アダクション/, ladder: plates(2.5, 0.6, 2.5, 12) },
  { match: /カーフ/, ladder: plates(8, 1, 5, 10) },
  { match: /チェストプレス/, ladder: plates(6, 1, 2.5, 8) },
  { match: /シーテッド.?ロ[ーウ]/, ladder: plates(8, 1, 2.5, 12) },
  { match: /アブドミナル/, ladder: plates(2, 0.6, 2.5, 8) },
  { match: /^バック(エクステンション)?$/, ladder: plates(2, 0.8, 2.5, 8) },
];

/** Free weights and cable work with the same words in the name are not on the stacks. */
const NOT_A_STACK = /ダンベル|バーベル|ケーブル|チューブ|ゴム|スミス|自重|ライン|ワンハンド/;

/** The stack of the machine, or null when the name is not one of the gym machines. */
export function ladderFor(name: string): number[] | null {
  if (NOT_A_STACK.test(name)) return null;
  const found = MACHINES.find((m) => m.match.test(name.replace(/\s/g, "")));
  return found ? found.ladder : null;
}

/** The first level heavier than the weight, or null at (or above) the top. */
export function levelAbove(ladder: number[], weight: number): number | null {
  return ladder.find((x) => x > weight + 0.05) ?? null;
}

/** The last level lighter than the weight, or null at (or below) the bottom. */
export function levelBelow(ladder: number[], weight: number): number | null {
  for (let i = ladder.length - 1; i >= 0; i--) if (ladder[i]! < weight - 0.05) return ladder[i]!;
  return null;
}

// ---- END OF machine-ladder.ts ----
