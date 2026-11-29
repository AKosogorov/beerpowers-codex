use strict;
use warnings;
use Cwd qw(getcwd);
use Digest::SHA qw(sha256_hex);
use File::Path qw(make_path);
use File::Temp qw(tempdir);
use JSON::PP;
use Test::More;
BEGIN { $0 = Cygwin::win_to_posix_path($0) if $^O eq 'cygwin' && $0 =~ /\\/ }
use FindBin qw($Bin);

my $handler = "$Bin/../plugins/beerpowers/bin/workspace.pl";
my $original = getcwd();
my $tmp = tempdir(CLEANUP => 1);
chdir $tmp or die $!;
END { chdir $original if defined $original }
my $code = 'feature/two-products';
my $dir = "memory/tasks/$code";
my $json = JSON::PP->new->canonical->utf8;
$ENV{GIT_AUTHOR_NAME} = $ENV{GIT_COMMITTER_NAME} = 'Evidence fixture';
$ENV{GIT_AUTHOR_EMAIL} = $ENV{GIT_COMMITTER_EMAIL} = 'test@example.invalid';
$ENV{GIT_CONFIG_GLOBAL} = '/dev/null';
$ENV{GIT_CONFIG_NOSYSTEM} = 1;
$ENV{GIT_ALLOW_PROTOCOL} = 'file';

sub run {
    open my $pipe, '-|', @_ or die $!;
    local $/;
    my $out = <$pipe> // '';
    close $pipe;
    return ($? >> 8, $out);
}
sub git {
    my ($status, $out) = run('git', @_);
    die "git @_ failed" if $status;
    chomp $out;
    return $out;
}
sub put {
    open my $file, '>:raw', $_[0] or die "$_[0]: $!";
    print {$file} $_[1];
    close $file or die $!;
}
sub bytes {
    open my $file, '<:raw', $_[0] or die "$_[0]: $!";
    local $/;
    return scalar <$file>;
}
sub digest { -f $_[0] ? sha256_hex(bytes($_[0])) : 'missing' }

git('init', '-qb', 'main');
my (%bases, @records);
for my $name (qw(api web)) {
    my $product = "projects/$name";
    make_path($product);
    git('-C', $product, 'init', '-qb', 'main');
    put("$product/README.md", "# $name\n\nCheck: git diff --check\n");
    git('-C', $product, 'add', '.');
    git('-C', $product, 'commit', '-qm', "seed $name");
    $bases{$name} = git('-C', $product, 'rev-parse', 'HEAD');
    my $checkout = $product;
    if ($name eq 'api') {
        $checkout = "worktrees/$code/$name";
        git('-C', $product, 'worktree', 'add', '-qb', $code, "$tmp/$checkout");
    } else {
        git('-C', $product, 'switch', '-qc', $code);
    }
    push @records, {name => $name, checkout => $checkout, baseSha => $bases{$name}, base => 'main', target => 'main'};
}
$ENV{BEERPOWERS_TESTS_JSON} = $json->encode({map { $_ => {command => 'git diff --check', source => 'README.md'} } qw(api web)});
is((run($^X, $handler, 'apply'))[0], 0, 'configure two products');
make_path($dir);
my $brief = "# $code\n\nКласс: feature. Cross-product date handling.\n\n" .
    join('', map { "Base-SHA $_: $bases{$_}\n" } qw(api web));
put("$dir/preflight.md", $brief);
put("$dir/checkouts.json", $json->encode({code => $code, repos => \@records}));
git('add', '.');
git('commit', '-qm', 'prepared multi-product task');

sub route {
    my ($repo, @args) = @_;
    local $ENV{BEERPOWERS_REPO} = $repo;
    return run($^X, $handler, @args);
}
sub feature {
    my ($repo, $event, $head, %args) = @_;
    local $ENV{BEERPOWERS_FEATURE_JSON} = $json->encode({head => $head, digest => digest("$dir/feature-state.json"), %args});
    return (route($repo, 'feature-state', $code, $event))[0];
}
sub handover {
    my ($repo, $action, $head, %args) = @_;
    local $ENV{BEERPOWERS_HANDOVER_JSON} = $json->encode({head => $head, digest => digest("$dir/handover.md"), %args});
    return (route($repo, 'handover', $code, $action))[0];
}
isnt((route('', 'feature-state', $code))[0], 0, 'ambiguous product selection stops');
put("$dir/preflight.md", $brief =~ s/^Base-SHA api: .+$/Base-SHA api: $bases{web}/mr);
isnt((route('api', 'feature-state', $code))[0], 0, 'legacy snapshot cannot override a different preflight base');
put("$dir/preflight.md", $brief);
for my $name (qw(api web)) {
    my $before = digest("$dir/feature-state.json");
    my ($status, $out) = route($name, 'feature-state', $code);
    is($status, 0, "status $name");
    like($out, qr/Evidence directory: \Q$dir\E\nBase: $bases{$name}\n/, 'pins project and original base');
    is(digest("$dir/feature-state.json"), $before, 'status remains read-only');
    is(feature($name, 'init', $bases{$name}, ui => 'no', requires_opponent => 'no', mode => 'C'), 0, "initialize $name");
    my $state = $json->decode(bytes("$dir/feature-state.json"))->{projects}{$name};
    is($state->{brief}, sha256_hex($brief), 'uses shared preflight');
    is($state->{base}, $bases{$name}, 'uses per-product SHA');
    is(handover($name, 'pause', $bases{$name}, date => '2026-11-24', phase => 'design', done => 'started', owner => $name,
        in_flight => 'Design pending', blockers => 'none', next => 'finish design'), 0, "update task pause from $name");
}
is(scalar(() = bytes("$dir/handover.md") =~ /^## Пауза$/mg), 1, 'one pause for the task');
put("$dir/review-report.md", "# Сохранённое общее ревью\n");
my ($status, $evidence) = route('api', 'handover', $code, 'status');
is($status, 0, 'читает состояние выбранного проекта');
like($evidence, qr!^Evidence: \Q$dir\E/review-report.md$!m, 'видно прежнее общее ревью');
like($evidence, qr!^Evidence: \Q$dir\E/handover.md$!m, 'видна общая пауза');
my $other_state = $json->decode(bytes("$dir/feature-state.json"))->{projects}{web};
my $other_pause = bytes("$dir/handover.md");
put("$dir/design-brief.md", "## Проект web\nDesign ready $bases{api}\n");
isnt(feature('api', 'design-ready', $bases{api}), 0, 'review cannot use sibling evidence');
put("$dir/design-brief.md", bytes("$dir/design-brief.md") . "## Проект api\nDesign ready $bases{api}\n");
is(feature('api', 'design-ready', $bases{api}), 0, 'record design in shared report');
my $checkout = $records[0]{checkout};
put("$checkout/amount.txt", "10.05\n");
git('-C', $checkout, 'add', 'amount.txt');
git('-C', $checkout, 'commit', '-qm', 'implement');
my $head = git('-C', $checkout, 'rev-parse', 'HEAD');
is(feature('api', 'implemented', $head), 0, 'linked checkout revision recorded');
put("$dir/early-review.md", "## Проект api\nEARLY PASS $head\n");
is(feature('api', 'early-pass', $head), 0, 'early review passes');
put("$dir/test-cases.md", "## Проект api\nFull run: $head exit=0\n");
is(feature('api', 'tests-pass', $head), 0, 'successful tested revision');
put("$dir/test-cases.md", bytes("$dir/test-cases.md") . "Mutation PASS $head\n");
is(feature('api', 'mutations-pass', $head), 0, 'mutation gate');
put("$dir/review-report.md", "## Проект api\nAPPROVED $head\n");
is(feature('api', 'final-approve', $head), 0, 'approved linked product');
my %finish = (base => $bases{api}, tested => $head, reviewed => $head, verdict => 'APPROVED', exit => 0);
put("$dir/preflight.md", $brief . "new acceptance\n");
isnt(handover('api', 'clear', $head, %finish), 0, 'changed shared preflight invalidates finish');
put("$dir/preflight.md", $brief);
isnt(handover('api', 'clear', $head, %finish), 0, 'open project prevents clearing the shared pause');
is(bytes("$dir/handover.md"), $other_pause, 'shared pause remains intact');
is_deeply($json->decode(bytes("$dir/feature-state.json"))->{projects}{web}, $other_state, 'other cursor remains intact');
isnt(handover('web', 'clear', $head, %finish), 0, 'cannot transfer completion');
is(feature('web', 'replan', $bases{web}, ui => 'no', requires_opponent => 'no'), 0, 'replan with reports written by a sibling');
sub web_report {
    my ($name, $line) = @_;
    my $path = "$dir/$name";
    my $body = bytes($path);
    if ($body =~ /^## Проект web$/m) { $body =~ s/(^## Проект web\n.*?)(?=^## Проект |\z)/$1$line\n/ms }
    else { $body .= "## Проект web\n$line\n" }
    put($path, $body);
}
web_report('design-brief.md', "Design ready $bases{web}");
is(feature('web', 'design-ready', $bases{web}), 0, 'advance second design on its own base');
my $web = $records[1]{checkout};
put("$web/view.txt", "date\n");
git('-C', $web, 'add', 'view.txt');
git('-C', $web, 'commit', '-qm', 'implement view');
my $view = git('-C', $web, 'rev-parse', 'HEAD');
is(feature('web', 'implemented', $view), 0, 'second implementation');
for my $step (['early-review.md', "EARLY PASS $view", 'early-pass'],
              ['test-cases.md', "Full run: $view exit=0", 'tests-pass'],
              ['test-cases.md', "Mutation PASS $view", 'mutations-pass'],
              ['review-report.md', "APPROVED $view", 'final-approve']) {
    web_report($step->[0], $step->[1]);
    is(feature('web', $step->[2], $view), 0, $step->[2]);
}
is(handover('api', 'clear', $head, %finish), 0, 'all checked revisions allow clearing the common pause');
unlike(bytes("$dir/handover.md"), qr/^## Пауза$/m, 'task resumed without a pending pause');
done_testing();
