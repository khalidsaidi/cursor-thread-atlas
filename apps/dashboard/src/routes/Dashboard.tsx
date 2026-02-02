import { Link } from 'react-router-dom';
import { Search, MessageSquare, Layers, ArrowLeft } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

const sections = [
  {
    title: 'Threads',
    description: 'Active + pinned threads with summaries and plan snapshots.',
    icon: Layers,
  },
  {
    title: 'Sessions',
    description: 'Recent conversations grouped by project and time window.',
    icon: MessageSquare,
  },
  {
    title: 'Search',
    description: 'Query across titles, summaries, and project tags.',
    icon: Search,
  },
];

export default function Dashboard() {
  return (
    <div className="min-h-screen bg-muted/30 text-foreground">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between px-6 py-6">
        <div>
          <p className="text-sm font-semibold">Thread Atlas Dashboard</p>
          <p className="text-xs text-muted-foreground">Local-only preview scaffold</p>
        </div>
        <div className="flex items-center gap-3">
          <Badge variant="secondary">Offline</Badge>
          <Button asChild variant="ghost" size="sm" className="gap-2">
            <Link to="/">
              <ArrowLeft className="h-4 w-4" /> Back
            </Link>
          </Button>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-6xl gap-6 px-6 pb-16">
        <div className="rounded-3xl border bg-background/70 p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-lg font-semibold">Welcome to your thread atlas</p>
              <p className="text-sm text-muted-foreground">
                The panels below are placeholders for the real thread, session, and search UIs.
              </p>
            </div>
            <Button>New thread</Button>
          </div>
        </div>

        <section className="grid gap-4 md:grid-cols-3">
          {sections.map(({ title, description, icon: Icon }) => (
            <Card key={title} className="border bg-white/80 shadow-sm">
              <CardHeader className="space-y-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl border bg-background">
                  <Icon className="h-5 w-5" />
                </div>
                <CardTitle className="text-lg">{title}</CardTitle>
                <CardDescription>{description}</CardDescription>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">
                Empty state — wiring comes next.
              </CardContent>
            </Card>
          ))}
        </section>
      </main>
    </div>
  );
}
