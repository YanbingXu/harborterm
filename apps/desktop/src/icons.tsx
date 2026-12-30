import React from "react";

interface IconProps {
  size?: number;
  className?: string;
}

const base = (size: number, className?: string): React.SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  className,
});

export const IconSidebar: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="9" y1="4" x2="9" y2="20" />
  </svg>
);

export const IconDrawerRight: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="15" y1="4" x2="15" y2="20" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

export const IconSplitH: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="12" y1="4" x2="12" y2="20" />
  </svg>
);

export const IconSplitV: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="3" y1="12" x2="21" y2="12" />
  </svg>
);

export const IconHistory: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="9" />
    <polyline points="12 7 12 12 15 15" />
  </svg>
);

export const IconGear: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export const IconBroadcast: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="2" />
    <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
    <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
    <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
  </svg>
);

export const IconFolder: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <path d="M3 6a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.5.68L12.6 6H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
  </svg>
);

export const IconFolderPlus: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <path d="M3 6a2 2 0 0 1 2-2h4.2l1.6 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
    <line x1="12" y1="10" x2="12" y2="16" />
    <line x1="9" y1="13" x2="15" y2="13" />
  </svg>
);

export const IconFile: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
  </svg>
);

export const IconUp: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <line x1="12" y1="19" x2="12" y2="5" />
    <polyline points="5 12 12 5 19 12" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <polyline points="23 4 23 10 17 10" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const IconEdit: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
  </svg>
);

export const IconLink: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...base(size, className)}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

export const IconKey: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg {...base(size, className)}>
    <circle cx="7.5" cy="15.5" r="5.5" />
    <path d="m21 2-9.6 9.6" />
    <path d="m15.5 7.5 3 3L22 7l-3-3" />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...base(size, className)}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ size = 11, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className}>
    <path d="M4 2.8l9 5.2-9 5.2V2.8z" />
  </svg>
);

export const IconStar: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...base(size, className)}>
    <path d="M12 3.2l2.62 5.31 5.86.85-4.24 4.13 1 5.83L12 16.57l-5.24 2.75 1-5.83-4.24-4.13 5.86-.85L12 3.2z" />
  </svg>
);

export const IconStarFilled: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <path d="M12 3.2l2.62 5.31 5.86.85-4.24 4.13 1 5.83L12 16.57l-5.24 2.75 1-5.83-4.24-4.13 5.86-.85L12 3.2z" />
  </svg>
);

export const IconInsert: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg {...base(size, className)}>
    <path d="M19 6v7a2 2 0 0 1-2 2H5" />
    <polyline points="9 11 5 15 9 19" />
  </svg>
);

export const IconJump: React.FC<IconProps> = ({ size = 10, className }) => (
  <svg {...base(size, className)}>
    <path d="M5 4v10h13" />
    <polyline points="14 10 18 14 14 18" />
  </svg>
);

export const IconChevronRight: React.FC<IconProps> = ({ size = 11, className }) => (
  <svg {...base(size, className)}>
    <polyline points="9 6 15 12 9 18" />
  </svg>
);

export const IconChevronDown: React.FC<IconProps> = ({ size = 11, className }) => (
  <svg {...base(size, className)}>
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

export const IconPalette: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="9" cy="9.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="14.5" cy="9" r="1" fill="currentColor" stroke="none" />
    <circle cx="15.5" cy="14" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconType: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <path d="M4.5 5.5h15" />
    <path d="M12 5.5v13" />
    <path d="M8.5 18.5h7" />
  </svg>
);

export const IconSliders: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <line x1="4" y1="7" x2="13" y2="7" />
    <line x1="17" y1="7" x2="20" y2="7" />
    <circle cx="15" cy="7" r="2" />
    <line x1="4" y1="17" x2="7" y2="17" />
    <line x1="11" y1="17" x2="20" y2="17" />
    <circle cx="9" cy="17" r="2" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...base(size, className)}>
    <path d="M12 3L4.5 6v5.7c0 4.65 3.15 7.8 7.5 9.3 4.35-1.5 7.5-4.65 7.5-9.3V6L12 3z" />
  </svg>
);
