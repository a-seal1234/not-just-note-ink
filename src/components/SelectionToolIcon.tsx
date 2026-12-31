import React from 'react';
import { BoxSelect, Eraser, Lasso, PenTool, Wand2 } from 'lucide-react';
import type { SelectionToolType } from '../types/editor';

const ICONS: Record<SelectionToolType, React.ComponentType<{ className?: string }>> = {
  'select-rect': BoxSelect,
  'select-lasso': Lasso,
  'select-wand': Wand2,
  'select-pen': PenTool,
  'select-eraser': Eraser,
};

/** Icon of the shared Selection button: shows which selection tool it picks. */
export const SelectionToolIcon: React.FC<{ tool: SelectionToolType; className?: string }> = ({
  tool,
  className,
}) => {
  const Icon = ICONS[tool];
  return <Icon className={className} />;
};
