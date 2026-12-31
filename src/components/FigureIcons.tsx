import React from 'react';

type IconProps = { className?: string };

const Icon: React.FC<IconProps & { children: React.ReactNode }> = ({ className = 'w-4 h-4', children }) => (
  <svg
    viewBox="0 0 24 24"
    className={className}
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const HEAD = 'M12 3c-4 0-6.5 2.9-6.5 7 0 5 3 11 6.5 11s6.5-6 6.5-11c0-4.1-2.5-7-6.5-7z';

/** One icon per group of face sliders, by group id */
const FACE_GROUP_ICONS: Record<string, React.ReactNode> = {
  head: <path d={HEAD} />,
  brows: (
    <>
      <path d="M3 10c1.5-2.5 4-3 6.5-1.5M21 10c-1.5-2.5-4-3-6.5-1.5" strokeWidth={2.5} />
      <path d="M4.5 15.5c1.2-1.3 3.3-1.3 4.5 0M15 15.5c1.2-1.3 3.3-1.3 4.5 0" />
    </>
  ),
  eyes: (
    <>
      <path d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx={12} cy={12} r={2.8} />
    </>
  ),
  nose: <path d="M13 3c0 5-4.5 8.5-5.5 12.5-.6 2.5 1.5 3.5 3 2.5 1 1.7 3 1.7 4 0 1.5.8 3-.3 2.5-2" />,
  mouth: (
    <>
      <path d="M2.5 12.5C5.5 9 8 7.5 10 7.5c1 0 1.5.7 2 .7s1-.7 2-.7c2 0 4.5 1.5 7.5 5-2.5 3.3-5.5 5-9.5 5s-7-1.7-9.5-5z" />
      <path d="M2.5 12.5c4 .8 6-.3 9.5.3 3.5-.6 5.5.5 9.5-.3" />
    </>
  ),
  jaw: (
    <>
      <path d="M4.5 5c0 6 .8 9 3 12 1.3 1.8 2.7 3 4.5 3s3.2-1.2 4.5-3c2.2-3 3-6 3-12" />
      <path d="M10 14.5h4" />
    </>
  ),
  ears: (
    <>
      <path d="M7 9.5C7 5.5 9.3 3 12.5 3S18 5.5 18 9c0 4-3 5-3.7 8-.5 2.3-1.8 4-3.8 4-2 0-3-1.3-3-3" />
      <path d="M10.5 9.5c0-1.8.8-3 2.2-3s2.2 1.2 2.2 2.7c0 2-2.4 2.3-2.4 4.3" />
    </>
  ),
  neck: (
    <>
      <path d="M7 3c0 3.5 2 6 5 6s5-2.5 5-6" />
      <path d="M8.5 8v5.5c0 2.5-2.5 4-6 5M15.5 8v5.5c0 2.5 2.5 4 6 5" />
    </>
  ),
  expression: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="M8 14c1 1.7 2.4 2.5 4 2.5s3-.8 4-2.5M8.5 9v.5M15.5 9v.5" />
    </>
  ),
};

export const FaceGroupIcon: React.FC<IconProps & { group: string }> = ({ group, className }) => (
  <Icon className={className}>{FACE_GROUP_ICONS[group]}</Icon>
);

/** Outlines of the face shapes, by slider id */
const FACE_SHAPES: Record<string, string> = {
  faceOval: HEAD,
  faceRound: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z',
  faceSquare: 'M8 4h8c2 0 3 1 3 3v8c0 3-2 5-5 5h-4c-3 0-5-2-5-5V7c0-2 1-3 3-3z',
  faceLong: 'M9.5 3h5C16.5 3 17.5 4.5 17.5 6.5v10c0 3-2 4.5-4 4.5h-3c-2 0-4-1.5-4-4.5v-10C6.5 4.5 7.5 3 9.5 3z',
  faceTriangle: 'M12 3c-3 0-4.5 2-5 5-.5 2.5-2.5 5-2.5 8 0 3 3 4.5 7.5 4.5s7.5-1.5 7.5-4.5c0-3-2-5.5-2.5-8-.5-3-2-5-5-5z',
  faceHeart: 'M12 5C10.5 3.5 8.5 3 7 3.5 4.5 4.3 4 7 4.5 9.5 5.3 14 9 18.5 12 21c3-2.5 6.7-7 7.5-11.5C20 7 19.5 4.3 17 3.5c-1.5-.5-3.5 0-5 1.5z',
  faceDiamond: 'M12 3c-2 0-3.5 1.5-4.5 4L5 12l3 5.5c1 2 2.3 3.5 4 3.5s3-1.5 4-3.5l3-5.5-2.5-5C15.5 4.5 14 3 12 3z',
};

export const FaceShapeIcon: React.FC<IconProps & { shape: string }> = ({ shape, className }) => (
  <Icon className={className}>
    <path d={FACE_SHAPES[shape]} />
  </Icon>
);

/** A face with the half that changes filled in, as it is seen from the front */
export const FaceSideIcon: React.FC<IconProps & { half: 'left' | 'right' | 'both' }> = ({ half, className }) => (
  <Icon className={className}>
    <path d={HEAD} />
    {half !== 'right' && (
      <path d="M12 3c-4 0-6.5 2.9-6.5 7 0 5 3 11 6.5 11z" fill="currentColor" stroke="none" />
    )}
    {half !== 'left' && (
      <path d="M12 3c4 0 6.5 2.9 6.5 7 0 5-3 11-6.5 11z" fill="currentColor" stroke="none" />
    )}
  </Icon>
);
