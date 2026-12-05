export type StoryboardExample = "explain" | "story" | "series";
export type StoryboardSceneId = "hook" | "story" | "final";

export interface StoryboardScene {
  id: StoryboardSceneId;
  name: string;
  title: string;
  stamp: string;
}

interface Example {
  title: string;
  scenes: [StoryboardScene, StoryboardScene, StoryboardScene];
}

function scenes(hook: string, story: string, final: string): Example["scenes"] {
  return [
    { id: "hook", name: "Hook", title: hook, stamp: "00:00" },
    { id: "story", name: "Story", title: story, stamp: "00:10" },
    { id: "final", name: "Final cut", title: final, stamp: "00:20" },
  ];
}

export const storyboardExamples: Record<StoryboardExample, Example> = {
  explain: {
    title: "Where do shadows go?",
    scenes: scenes(
      "Why does your shadow move?",
      "Light travels in a straight line.",
      "Move the light. Move the shadow.",
    ),
  },
  story: {
    title: "The long way",
    scenes: scenes(
      "What if you took the long way home?",
      "Some roads change what you notice.",
      "The long way is worth it.",
    ),
  },
  series: {
    title: "One-minute desk reset",
    scenes: scenes("Start with one surface.", "Give each tool a home.", "Leave room for tomorrow."),
  },
};
