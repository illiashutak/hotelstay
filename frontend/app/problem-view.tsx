import type { Problem } from '../lib/api';

export function ProblemView({ problem }: { problem: Problem }) {
  return (
    <div className="problem" role="alert">
      <p>
        <strong>
          {problem.status ? `${problem.status} ` : ''}
          {problem.title}
        </strong>
      </p>
      {problem.detail && <p>{problem.detail}</p>}
      {problem.requestId && <p>X-Request-ID: {problem.requestId}</p>}
    </div>
  );
}
