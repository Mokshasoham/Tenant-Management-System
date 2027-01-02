import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import StatCard from '../StatCard.jsx';

// Simple mock icon component
function MockIcon(props) {
  return <svg data-testid="mock-icon" {...props} />;
}

describe('StatCard component', () => {
  it('renders title and metric value when not loading', () => {
    render(
      <StatCard
        title="Total Properties"
        value="42"
        icon={MockIcon}
        color="bg-blue-50"
        textColor="text-blue-600"
        loading={false}
      />
    );

    expect(screen.getByText('Total Properties')).toBeDefined();
    expect(screen.getByText('42')).toBeDefined();
    expect(screen.getByTestId('mock-icon')).toBeDefined();
  });

  it('renders loading skeleton pulse when loading is true', () => {
    const { container } = render(
      <StatCard
        title="Active Tenants"
        value="128"
        icon={MockIcon}
        color="bg-green-50"
        textColor="text-green-600"
        loading={true}
      />
    );

    expect(screen.getByText('Active Tenants')).toBeDefined();
    // Metric value should not be rendered while loading
    expect(screen.queryByText('128')).toBeNull();
    // Skeleton pulse placeholder element should exist
    const skeleton = container.querySelector('.animate-pulse');
    expect(skeleton).not.toBeNull();
  });
});
