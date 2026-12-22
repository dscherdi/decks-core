import { DEFAULT_DECK_PROFILE } from "../../database/types";
import type { DeckTree, TreeNode } from "../../utils/deck-tree";
import { examNumbersFor, examTargets, studyDeckIds, type ExamAttemptSummary, type ExamData } from "../ExamProgress";

const examProfile = { ...DEFAULT_DECK_PROFILE, examEnabled: true, examSettings: { ...DEFAULT_DECK_PROFILE.examSettings!, passScorePct: 70 } };

function leaf(id: string, exam: boolean): TreeNode {
	return {
		id,
		kind: 'leaf',
		name: id,
		depth: 2,
		children: [],
		deckIds: [id],
		newCount: 0,
		dueCount: 0,
		hasLimit: false,
		pinned: false,
		fileDeck: {
			id,
			name: id,
			filepath: `${id}.md`,
			tag: '#decks',
			profile: exam ? examProfile : DEFAULT_DECK_PROFILE
		} as TreeNode['fileDeck']
	};
}

function folder(children: TreeNode[]): TreeNode {
	return {
		id: 'dir:Mathe',
		kind: 'folder',
		name: 'Mathe',
		depth: 1,
		children,
		deckIds: children.flatMap((child) => child.deckIds),
		newCount: 0,
		dueCount: 0,
		hasLimit: false,
		pinned: false
	};
}

const attempt = (deckKey: string, scorePct: number, endedAt: string): ExamAttemptSummary => ({
	deckKey,
	endedAt,
	scorePct,
	passed: scorePct >= 70
});

const data: ExamData = {
	readiness: new Map([
		['analysis', { secure: 12, correct: 13, missed: 6, untried: 9 }],
		['algebra', { secure: 10, correct: 14, missed: 9, untried: 7 }]
	]),
	attempts: new Map([
		['analysis', [attempt('analysis', 78, '2026-12-10'), attempt('analysis', 55, '2026-12-01')]],
		['algebra', [attempt('algebra', 54, '2026-12-09')]]
	])
};

const examIds = new Set(['analysis', 'algebra']);

describe('exam numbers on a deck list', () => {
	it('gives an exam deck its readiness, attempts and pass mark', () => {
		const numbers = examNumbersFor(leaf('analysis', true), data, examIds);
		expect(numbers).toMatchObject({ exams: 1, tried: 1, passed: 1, passMark: 70, onlyExams: true });
		expect(numbers?.readiness).toEqual({ secure: 12, correct: 13, missed: 6, untried: 9 });
		expect(numbers?.attempts.map((a) => a.scorePct)).toEqual([78, 55]);
	});

	it('gives a study deck nothing', () => {
		expect(examNumbersFor(leaf('limits', false), data, examIds)).toBeNull();
	});

	it('sums a folder’s exam decks and counts their latest results', () => {
		const node = folder([leaf('limits', false), leaf('analysis', true), leaf('algebra', true)]);
		const numbers = examNumbersFor(node, data, examIds);
		expect(numbers).toMatchObject({ exams: 2, tried: 2, passed: 1, onlyExams: false, attempts: [] });
		expect(numbers?.readiness).toEqual({ secure: 22, correct: 27, missed: 15, untried: 16 });
		expect(studyDeckIds(node.deckIds, examIds)).toEqual(['limits']);
	});

	it('lets a folder of exams only show readiness on its ring', () => {
		const numbers = examNumbersFor(folder([leaf('analysis', true), leaf('algebra', true)]), data, examIds);
		expect(numbers?.onlyExams).toBe(true);
	});

	it('loads exam file decks and exam tag groups', () => {
		const group: TreeNode = {
			...folder([]),
			id: 'tag:klausur',
			deckIds: ['x', 'y'],
			group: { tag: '#klausur', deckIds: ['x', 'y'], profile: examProfile } as TreeNode['group']
		};
		const tree: DeckTree = { pinned: folder([]), sections: [{ ...folder([group]), kind: 'section' }], archived: folder([]) };
		const targets = examTargets(tree, new Set(['analysis']));
		expect(targets.keys.sort()).toEqual(['#klausur', 'analysis']);
		expect(targets.deckIds.sort()).toEqual(['analysis', 'x', 'y']);
	});
});
