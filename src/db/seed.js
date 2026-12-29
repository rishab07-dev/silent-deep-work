export const DEFAULT_ROOMS = [
  {
    slug: 'dsa-grind',
    name: 'DSA Grind',
    description: 'Algorithms, LeetCode, system design, and whiteboard prep in strict silence.',
    focusMins: 25,
    breakMins: 5,
    isPrivate: false,
  },
  {
    slug: 'exam-prep',
    name: 'Exam Prep',
    description: 'Deep reading, active recall, problem sets, and flashcard sprints.',
    focusMins: 50,
    breakMins: 5,
    isPrivate: false,
  },
  {
    slug: 'late-night-coding',
    name: 'Late Night Coding',
    description: 'Shipping side projects, debugging, and heads-down engineering blocks.',
    focusMins: 50,
    breakMins: 5,
    isPrivate: false,
  },
  {
    slug: 'thesis-writing',
    name: 'Thesis & Writing',
    description: 'Distraction-free writing sprints for papers, docs, and long-form drafts.',
    focusMins: 25,
    breakMins: 5,
    isPrivate: false,
  },
  {
    slug: 'indie-hacking',
    name: 'Indie & Product Sprint',
    description: 'Build, ship, and iterate on SaaS, design, and launches without distractions.',
    focusMins: 50,
    breakMins: 5,
    isPrivate: false,
  },
  {
    slug: 'reading-research',
    name: 'Reading & Research',
    description: 'Dense technical books, papers, and literature reviews in quiet company.',
    focusMins: 25,
    breakMins: 5,
    isPrivate: false,
  },
];

export async function seedDefaultRooms(db) {
  for (const room of DEFAULT_ROOMS) {
    const existing = await db.getRoomBySlug(room.slug);
    if (!existing) {
      await db.createRoom(room);
    }
  }
}
