import { Link } from 'react-router-dom';
import { ArrowRight, Sparkles, FolderGit2, Waypoints } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

const highlights = [
  {
    title: 'Threads across repos',
    description: 'Resume work with a single thread context, even when the repo changes.',
    icon: Waypoints,
  },
  {
    title: 'Audit-first capture',
    description: 'See exactly what hooks recorded with a transparent local audit log.',
    icon: FolderGit2,
  },
  {
    title: 'Local-first by default',
    description: 'No cloud sync until you explicitly enable it in settings.',
    icon: Sparkles,
  },
];

export default function Marketing() {
  return (
    <div className="min-h-screen bg-[radial-gradient(circle_at_top,_hsl(var(--muted))_0%,_hsl(var(--background))_55%)] text-foreground">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between px-6 py-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl border bg-white/70 text-sm font-semibold shadow-sm">
            CTA
          </div>
          <div>
            <p className="text-sm font-semibold">Cursor Thread Atlas</p>
            <p className="text-xs text-muted-foreground">Threads across projects</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <Badge variant="secondary">Local-first</Badge>
          <Button asChild size="sm" className="gap-2">
            <Link to="/app">
              Open dashboard <ArrowRight className="h-4 w-4" />
            </Link>
          </Button>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-6xl gap-8 px-6 pb-16 pt-10">
        <section className="grid gap-6">
          <div className="flex flex-wrap items-center gap-3 text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
            <span>Threads that travel</span>
            <span>•</span>
            <span>Audit you can trust</span>
          </div>
          <h1 className="max-w-3xl text-4xl font-semibold leading-tight md:text-5xl">
            Turn every Cursor chat into a cross-repo thread you can resume anytime.
          </h1>
          <p className="max-w-2xl text-base text-muted-foreground md:text-lg">
            Cursor Thread Atlas keeps your sessions stitched together, with a local audit log and
            deliberate, graduated enforcement. No secrets. No surprises.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="lg" className="gap-2">
              Start a thread <ArrowRight className="h-4 w-4" />
            </Button>
            <Button variant="outline" size="lg">
              See how hooks work
            </Button>
          </div>
        </section>

        <section className="grid gap-4 md:grid-cols-3">
          {highlights.map(({ title, description, icon: Icon }) => (
            <Card key={title} className="border bg-white/70 shadow-sm">
              <CardHeader className="space-y-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl border bg-background">
                  <Icon className="h-5 w-5" />
                </div>
                <CardTitle className="text-lg">{title}</CardTitle>
                <CardDescription>{description}</CardDescription>
              </CardHeader>
              <CardContent>
                <Badge variant="outline">Soon</Badge>
              </CardContent>
            </Card>
          ))}
        </section>
      </main>
    </div>
  );
}
