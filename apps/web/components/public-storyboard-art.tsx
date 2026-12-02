import type { JSX } from "react";
import type { StoryboardExample, StoryboardSceneId } from "./public-storyboard-examples";
import styles from "./public-home.module.css";

const roadRidges: Record<StoryboardSceneId, string> = {
  hook: "M0 504 70 435 108 467 207 294 266 380 360 320V640H0Z",
  story: "M0 392 81 480 141 406 226 489 294 379 360 453V640H0Z",
  final: "M0 378 68 432 148 396 213 434 310 336 360 389V640H0Z",
};

export function StoryboardArt({
  example,
  scene,
}: {
  example: StoryboardExample;
  scene: StoryboardSceneId;
}): JSX.Element {
  return (
    <svg viewBox="0 0 360 640" className={styles.art} preserveAspectRatio="xMidYMid slice">
      {example === "explain" ? (
        <ShadowArt scene={scene} />
      ) : example === "series" ? (
        <DeskArt scene={scene} />
      ) : (
        <RoadArt scene={scene} />
      )}
    </svg>
  );
}

function RoadArt({ scene }: { scene: StoryboardSceneId }): JSX.Element {
  return (
    <>
      <path className={styles.ridgeBack} d="M0 341 55 300 130 371 230 247 298 302 360 238V640H0Z" />
      <path className={styles.ridgeFront} d={roadRidges[scene]} />
      <path
        className={styles.road}
        d="M131 650c104-105 165-151 137-180-13-14-86-10-79-34 4-12 27-25 50-38"
      />
    </>
  );
}

const lightPositions = {
  hook: { x: 82, y: 208, shade: "M157 372h39l138 126h-75Z", sky: "#ec995f" },
  story: { x: 183, y: 111, shade: "M157 372h39l8 90h-57Z", sky: "#5c9896" },
  final: { x: 284, y: 207, shade: "M157 372h39L96 498H23Z", sky: "#bf8373" },
} as const;

function ShadowArt({ scene }: { scene: StoryboardSceneId }): JSX.Element {
  const sun = lightPositions[scene];
  return (
    <>
      <rect width="360" height="640" fill={sun.sky} />
      <circle cx={sun.x} cy={sun.y} r="62" fill="#ffe0a2" opacity=".32" />
      <circle cx={sun.x} cy={sun.y} r="39" fill="#fff0ba" />
      <path
        d={`M${sun.x} ${sun.y + 45} 156 317 M${sun.x} ${sun.y + 45} 200 317`}
        stroke="#ffe5b4"
        strokeWidth="3"
        strokeDasharray="6 10"
        opacity=".75"
      />
      <path d="M0 388 360 343V640H0Z" fill="#9a544b" />
      <path d={sun.shade} fill="#442b40" />
      <path d="m157 310 23-13 24 10v62l-16 12-31-9Z" fill="#ffd2a9" />
      <path d="m180 316 24-9v62l-16 12Z" fill="#ce715a" />
      <path d="m157 310 23-13 24 10-24 9Z" fill="#fff0bf" />
      <path d="M0 521 360 536M0 574l360 18" stroke="#d18a6d" strokeWidth="2" opacity=".45" />
    </>
  );
}

const deskTools = {
  hook: {
    book: "translate(44 201) rotate(-22)",
    pencil: "translate(220 294) rotate(27)",
    note: "translate(267 421) rotate(17)",
  },
  story: {
    book: "translate(63 241) rotate(-7)",
    pencil: "translate(236 241) rotate(9)",
    note: "translate(121 409) rotate(-8)",
  },
  final: { book: "translate(74 246)", pencil: "translate(251 246)", note: "translate(216 416)" },
} as const;

function DeskArt({ scene }: { scene: StoryboardSceneId }): JSX.Element {
  const tools = deskTools[scene];
  return (
    <>
      <rect width="360" height="640" fill="#cdb4d7" />
      <path
        d="M0 212 360 152M0 352l360-60M0 492l360-60M0 632l360-60"
        stroke="#b89bc6"
        strokeWidth="3"
      />
      <path
        d="M22 418c24-18 24-59 2-84m-2 84c-2-30 9-51 29-66"
        stroke="#416750"
        strokeWidth="8"
        strokeLinecap="round"
        fill="none"
      />
      <ellipse cx="26" cy="420" rx="30" ry="28" fill="#735170" />
      <ellipse cx="27" cy="419" rx="22" ry="21" fill="#946c8a" />
      <path d="M289 116h35l8 55h-54Z" fill="#723a5d" />
      <ellipse cx="305" cy="116" rx="17" ry="7" fill="#fdca9b" />
      <path
        d="M307 75v33M294 90l9 17M325 86l-12 21"
        stroke="#44745d"
        strokeWidth="5"
        strokeLinecap="round"
      />
      {scene !== "hook" ? (
        <rect x="61" y="223" width="219" height="150" rx="21" fill="#9d779d" />
      ) : null}
      <g transform={tools.book}>
        <rect
          width="100"
          height="112"
          rx="10"
          fill="#46355c"
          opacity=".35"
          transform="translate(6 8)"
        />
        <rect width="100" height="112" rx="10" fill="#51446d" />
        <path d="M14 0v112M30 31h56M30 44h40" stroke="#ecd6e9" strokeWidth="3" opacity=".7" />
      </g>
      <g transform={tools.pencil}>
        <path d="M0 0h11v84l-5 15-6-15Z" fill="#f5a571" />
        <path d="m0 84 6 15 5-15Z" fill="#fce1ab" />
      </g>
      <g transform={tools.note}>
        <path d="M0 0h57v45L41 60H0Z" fill="#fff0a9" />
        <path d="m41 60 16-15H41Z" fill="#e4bb77" />
        <path d="M9 14h36M9 23h29M9 32h19" stroke="#a37377" strokeWidth="2" opacity=".65" />
      </g>
    </>
  );
}
