import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import LoadingSpinner from '../LoadingSpinner.jsx';

describe('LoadingSpinner component', () => {
  it('renders loading text properly', () => {
    render(<LoadingSpinner />);
    expect(screen.getByText('Loading...')).toBeDefined();
  });

  it('renders inline container by default without fullScreen styles', () => {
    const { container } = render(<LoadingSpinner />);
    const outerDiv = container.firstChild;
    expect(outerDiv.className).toContain('flex items-center justify-center');
    expect(outerDiv.className).not.toContain('fixed inset-0');
  });

  it('applies fullScreen overlay classes when fullScreen is true', () => {
    const { container } = render(<LoadingSpinner fullScreen={true} />);
    const outerDiv = container.firstChild;
    expect(outerDiv.className).toContain('fixed inset-0 bg-white/80 z-50');
  });
});
