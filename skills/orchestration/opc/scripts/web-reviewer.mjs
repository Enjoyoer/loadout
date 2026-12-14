import { execFileSync } from 'node:child_process';
import { MAX_CHATGPT_BROWSER_TABS } from './agent-routing.mjs';
import { gitEnvironment, readTask, updateTask } from './task-state.mjs';

export { MAX_CHATGPT_BROWSER_TABS };
const terminal = new Set(['approved', 'changes_requested', 'failed']);
const latest = task => task.reviewer?.rounds?.at(-1);

function github(args) {
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 8 * 1024 * 1024 }));
}

export function buildReviewPrompt() {
  throw Error('web reviewer retired; no replacement is selected');
}

// Historical rounds remain readable and collectible, but no new web reviewer can launch.
export function prepareReviewLaunch() {
  throw Error('web reviewer retired; no replacement is selected');
}

export function recordReviewLaunchFailure(taskPath, { roundId, error, terminal = false }) {
  const message = error instanceof Error ? error.message : String(error || 'Paseo create_agent failed');
  return updateTask(taskPath, current => {
    const round = latest(current);
    if (!round || round.id !== roundId || round.status !== 'launching') throw Error('review round changed during launch');
    Object.assign(round, {
      status: terminal ? 'failed' : 'uncertain',
      failure: message,
      ...(terminal ? { unavailable: true } : {}),
    });
  }).reviewer.rounds.at(-1);
}

// Call only with observed terminal Paseo status, never with conversational claims of completion.
export function collectReview(taskPath, { agentId, status, reviewId, reason, labels, query = github }) {
  let task = readTask(taskPath), round = latest(task);
  // Recover a lost create response only from the actual Paseo agent's matching labels.
  if (round?.status === 'uncertain' && typeof agentId === 'string' && agentId &&
      labels?.['opc.review-round'] === round.id && labels?.['opc.run'] === task.id &&
      ['finished', 'failed'].includes(status)) {
    task = updateTask(taskPath, current => {
      if (latest(current)?.id !== round.id || latest(current).status !== 'uncertain') throw Error('review round changed during reconciliation');
      if (current.reviewer.rounds.some(item => item.agent_id === agentId)) throw Error('fresh reviewer agent required');
      Object.assign(latest(current), { agent_id: agentId, status: 'running' });
    });
    round = latest(task);
  }
  if (!round?.agent_id || round.agent_id !== agentId) throw Error('reviewer agent identity mismatch');
  if (terminal.has(round.status)) return round;
  if (round.status !== 'running' || !['finished', 'failed'].includes(status)) throw Error('wait for terminal Paseo status; never steer the reviewer');
  let result;
  try {
    if (status === 'failed') throw Error(reason || 'platform bounded retries exhausted');
    const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(task.repository.remote)?.[1];
    if (!repo || !Number.isSafeInteger(round.pr) || !Number.isSafeInteger(reviewId)) throw Error('GitHub repository, numeric PR and review ID required');
    const review = query(['api', `repos/${repo}/pulls/${round.pr}/reviews/${reviewId}`]);
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) throw Error('no verdict');
    result = { status: review.state === 'APPROVED' ? 'approved' : 'changes_requested', review_id: review.id,
      reviewer_login: review.user.login, review_url: review.html_url };
  } catch (error) {
    result = { status: 'failed', failure: error.message, unavailable: true };
  }
  return updateTask(taskPath, current => {
    if (latest(current)?.id !== round.id || latest(current).status !== 'running') throw Error('review round changed during collection');
    Object.assign(latest(current), result);
  }).reviewer.rounds.at(-1);
}
