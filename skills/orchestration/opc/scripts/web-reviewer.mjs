import { execFileSync } from 'node:child_process';
import { MAX_CHATGPT_BROWSER_TABS } from './agent-routing.mjs';
import { assertRepository, git, gitEnvironment, readTask, updateTask } from './task-state.mjs';

export { MAX_CHATGPT_BROWSER_TABS };
const terminal = new Set(['approved', 'changes_requested', 'failed']);
const latest = task => task.reviewer?.rounds?.at(-1);
const login = value => typeof value === 'string' ? value.toLowerCase() : '';

function github(args) {
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', env: gitEnvironment(), maxBuffer: 8 * 1024 * 1024 }));
}
function target(task, pr, query) {
  assertRepository(task);
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(task.repository.remote)?.[1];
  if (!repo || !Number.isSafeInteger(pr) || pr < 1) throw Error('GitHub repository and numeric PR required');
  const endpoint = `repos/${repo}/pulls/${pr}`;
  const state = query(['api', endpoint]);
  const head = git(task.repository.working_directory, 'rev-parse', 'HEAD');
  if (state.number !== pr || state.head?.sha !== head || state.head?.ref !== task.repository.branch ||
      state.head?.repo?.full_name !== repo || state.base?.repo?.full_name !== repo ||
      state.base?.ref !== task.repository.base_branch || !login(state.user?.login) ||
      state.state !== 'open' || state.merged || state.draft) throw Error('open PR repository, base, branch, author, or head mismatch');
  if (git(task.repository.working_directory, 'status', '--porcelain')) throw Error('review requires a clean committed head');
  return { repo, endpoint, state, head };
}

export function buildReviewPrompt() {
  throw Error('web reviewer retired; no replacement is selected');
}

// Historical rounds remain readable and collectible, but no new web reviewer can launch.
export function prepareReviewLaunch() {
  throw Error('web reviewer retired; no replacement is selected');
}

export function bindReviewAgent(taskPath, { roundId, result }) {
  if (!result?.agentId || typeof result.agentId !== 'string') throw Error('Paseo launch returned no agent identity');
  return updateTask(taskPath, current => {
    const round = latest(current);
    if (!round || round.id !== roundId || round.status !== 'launching') throw Error('review round changed during launch');
    if (current.reviewer.rounds.some(item => item.agent_id === result.agentId)) throw Error('fresh reviewer agent required');
    Object.assign(round, { agent_id: result.agentId, status: 'running' });
  }).reviewer.rounds.at(-1);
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

function formalReview(state, reviews, round, reviewId) {
  if (!Array.isArray(reviews) || reviews.length >= 100) throw Error('complete review history required');
  const review = reviews.find(item => item.id === reviewId);
  if (!Number.isSafeInteger(reviewId) || reviewId < 1 || !review ||
      !['APPROVED', 'CHANGES_REQUESTED'].includes(review.state) || review.commit_id !== round.head ||
      state.head?.sha !== round.head || !login(state.user?.login) || !login(review.user?.login) ||
      login(review.user.login) === login(state.user.login)) throw Error('exact-head non-author formal verdict required');
  const newest = reviews.filter(item => login(item.user?.login) === login(review.user.login)).sort((a, b) => a.id - b.id).at(-1);
  if (newest.id !== reviewId) throw Error('review superseded by a later review');
  return review;
}

function currentChangesRequested(state, reviews, head) {
  if (!Array.isArray(reviews) || reviews.length >= 100) throw Error('complete review history required');
  const author = login(state.user?.login), latestVerdicts = new Map();
  if (!author) throw Error('PR author identity required');
  for (const review of reviews) {
    const reviewer = login(review.user?.login);
    if (!Number.isSafeInteger(review.id) || review.id < 1 || !reviewer) throw Error('valid complete review history required');
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) continue;
    const previous = latestVerdicts.get(reviewer);
    if (!previous || review.id > previous.id) latestVerdicts.set(reviewer, review);
  }
  return [...latestVerdicts.values()]
    .filter(review => review.state === 'CHANGES_REQUESTED' && review.commit_id === head && login(review.user.login) !== author)
    .sort((a, b) => b.id - a.id);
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
    const { endpoint } = target(task, round.pr, query);
    const reviews = query(['api', `${endpoint}/reviews?per_page=100`]);
    const { state } = target(task, round.pr, query);
    const requested = currentChangesRequested(state, reviews, round.head)[0];
    const review = requested ?? formalReview(state, reviews, round, reviewId);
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

// Recheck live GitHub evidence at delivery, including dismissals and head movement.
export function requireReviewApproval(task, { pr, head, state, reviews }) {
  const round = latest(task);
  if (!round?.agent_id || round.status !== 'approved' || round.pr !== pr || round.head !== head) {
    throw Error('completed exact-head reviewer approval required');
  }
  const review = formalReview(state, reviews, round, round.review_id);
  if (review.state !== 'APPROVED' || login(review.user.login) !== login(round.reviewer_login)) throw Error('exact-head non-author approval required');
  return review;
}

// A terminal Pro failure makes review unavailable, not silently approved. Delivery
// may continue after normal PM verification for the same PR. It never becomes
// approval evidence. Any reviewer's current CHANGES_REQUESTED blocks delivery,
// with review unavailable or with the recorded approval.
export function requireReviewDelivery(task, { pr, head, state, reviews }) {
  if (currentChangesRequested(state, reviews, head).length) {
    throw Error('current exact-head non-author CHANGES_REQUESTED review blocks delivery');
  }
  const round = latest(task);
  if (round?.status === 'failed' && round.unavailable === true && round.pr === pr) {
    return { status: 'unavailable', reason: round.failure };
  }
  return { status: 'approved', review: requireReviewApproval(task, { pr, head, state, reviews }) };
}
