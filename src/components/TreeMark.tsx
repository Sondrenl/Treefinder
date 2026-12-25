import type React from 'react';

interface TreeMarkProps {
  className?: string;
}

/**
 * Minimal geometric conifer brand mark matching Focus-timer's EggTimerIcon line-art craft.
 */
export const TreeMark: React.FC<TreeMarkProps> = ({ className = 'w-6 h-6' }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M12 3 7.5 10h9L12 3Z" />
    <path d="M12 8.5 6 16.5h12L12 8.5Z" />
    <path d="M12 16.5V21" />
    <path d="M9.5 21h5" />
  </svg>
);
