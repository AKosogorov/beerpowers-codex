use strict;
use warnings;
use Cwd qw(getcwd);
use File::Find;
use File::Path qw(make_path);
use File::Temp qw(tempdir);
use Digest::SHA qw(sha256_hex);
use Encode qw(encode);
use JSON::PP;
use Test::More;
BEGIN { $0 = Cygwin::win_to_posix_path($0) if $^O eq 'cygwin' && $0 =~ /\\/ }
use FindBin qw($Bin);

my $handler = "$Bin/../plugins/beerpowers/bin/workspace.pl";
my $original = getcwd();
my $tmp = tempdir(CLEANUP => 1);
my $product = 'projects/demo';
my $code = 'fix/header-scroll';
my $file = "memory/tasks/$code/preflight.md";
my $json = JSON::PP->new->utf8;
sub put {
    open my $fh, '>:raw', $_[0] or die "$_[0]: $!";
    print {$fh} $_[1];
    close $fh or die $!;
}
sub read_all {
    open my $fh, '<:raw', $_[0] or die "$_[0]: $!";
    local $/;
    return scalar(<$fh>) // '';
}
sub run_cmd {
    open my $fh, '-|', @_ or die $!;
    local $/;
    my $out = <$fh> // '';
    close $fh;
    return ($? >> 8, $out);
}
sub git {
    my ($status, $out) = run_cmd('git', @_);
    die "git @_ failed" if $status;
    chomp $out;
    return $out;
}
sub start {
    return run_cmd($^X, $handler, 'task-start', @_);
}
sub snapshot {
    my %result;
    find({no_chdir => 1, wanted => sub {
        $result{$_} = -d $_ ? 'dir' : sha256_hex(read_all($_));
    }}, '.');
    return \%result;
}

make_path("$tmp/work space/$product");
chdir "$tmp/work space" or die $!;
END { chdir $original if defined $original }
$ENV{GIT_AUTHOR_NAME} = $ENV{GIT_COMMITTER_NAME} = 'Test';
$ENV{GIT_AUTHOR_EMAIL} = $ENV{GIT_COMMITTER_EMAIL} = 'test@example.org';
$ENV{GIT_CONFIG_GLOBAL} = '/dev/null';
$ENV{GIT_CONFIG_NOSYSTEM} = 1;
git('init', '-qb', 'outer');
git('-C', $product, 'init', '-qb', 'stable');
put("$product/README.md", "Project\n");
git('-C', $product, 'add', '.');
git('-C', $product, 'commit', '-qm', 'local default');
git('clone', '-q', '--bare', $product, "$tmp/remote.git");
git('-C', $product, 'remote', 'add', 'origin', "$tmp/remote.git");
git('clone', '-q', "$tmp/remote.git", "$tmp/author");
put("$tmp/author/new", "remote only\n");
git('-C', "$tmp/author", 'add', 'new');
git('-C', "$tmp/author", 'commit', '-qm', 'remote default advanced');
git('-C', "$tmp/author", 'push', '-q', 'origin', 'stable');
my $remote_tip = git('-C', "$tmp/author", 'rev-parse', 'HEAD');
git('-C', $product, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/obsolete');
local $ENV{BEERPOWERS_TEST_COMMAND} = 'git diff --check';
local $ENV{BEERPOWERS_TEST_SOURCE} = 'README.md';
is((run_cmd($^X, $handler, 'apply'))[0], 0, 'setup');
put('.codex/workspace.json', '{"beerpowers":"0.2.0"}');
git('add', '.');
git('commit', '-qm', 'configured by 0.2.0');
my $initial = git('rev-parse', 'HEAD');

my $snapshot = snapshot();
my ($status, $out) = start($code, '--preview');
is($status, 0, 'preview supported on legacy workspace');
my $request = $json->decode($out);
is($request->{tasks}[0]{code}, $code, 'descriptive name accepts slash');
is_deeply(snapshot(), $snapshot, 'preview preserves both checkouts and their indexes');
for my $bad ('../outside', 'fix//bad', 'fix/NUL.txt', 'fix/COM1', 'a:b', 'HEAD', '-b', 'fix\\bad') {
    isnt((start($bad))[0], 0, "reject $bad");
}
isnt((start($code, '--repo', 'demo'))[0], 0, 'repo selection is internal');
($status, $out) = start('one@stable', 'two@other', '--worktree', 'Exact user text', '--', 'two words');
$request = $json->decode($out);
is_deeply([map { $_->{base} } @{$request->{tasks}}], ['stable','other'], 'each task owns its base');
is($request->{clarification}, 'Exact user text', 'chat clarification preserved');
is_deeply($request->{hookArgs}, ['two words'], 'hook argument kept intact');
my $recovery = 'resume/existing';
make_path("memory/tasks/$recovery");
put("memory/tasks/$recovery/preflight.md", "Manually completed brief\n");
git('add', "memory/tasks/$recovery/preflight.md");
git('commit', '-qm', 'existing archive');
git('-C', $product, 'fetch', 'origin', 'stable');
git('-C', $product, 'remote', 'set-head', 'origin', 'stable');
git('-C', $product, 'checkout', '-qb', $recovery, 'origin/stable');

# Hand the reviewer an immutable, complete product patch even when the lead's
# current directory is the external workspace. No Git calls by the reviewer.
put("$product/format", "implementation\n");
git('-C', $product, 'add', '--', 'format');
git('-C', $product, 'commit', '-qm', 'implementation');
my $implementation = git('-C', $product, 'rev-parse', 'HEAD');
put("$product/format.t", "regression test\n");
git('-C', $product, 'add', '--', 'format.t');
git('-C', $product, 'commit', '-qm', 'regression coverage');
my $source = git('-C', $product, 'rev-parse', 'HEAD');
sub review_patch {
    return run_cmd($^X, $handler, 'review-diff', @_);
}
($status, $out) = review_patch($recovery, $remote_tip, $source);
is($status, 0, 'review handoff from legacy workspace');
like($out, qr/^Source: \Q$source\E$/m, 'handoff identifies tested source');
my ($patch) = $out =~ /^Patch: (.+)$/m;
ok(defined($patch) && -f $patch, 'full patch is available to role by path');
if (defined $patch && -f $patch) {
    is(read_all($patch), (run_cmd('git', '-C', $product, 'diff', '--binary', '--full-index',
        '--no-ext-diff', '--no-textconv', $remote_tip, $source, '--'))[1], 'patch includes implementation and later test commit');
    unlink $patch or die $!;
}
isnt((review_patch($recovery, $remote_tip, $implementation))[0], 0, 'stale source rejected');
isnt((review_patch('wrong-branch', $remote_tip, $source))[0], 0, 'wrong checkout rejected');
isnt((review_patch($recovery, 'HEAD', $source))[0], 0, 'floating base rejected');
put("$product/unlisted.t", "uncommitted test\n");
isnt((review_patch($recovery, $remote_tip, $source))[0], 0, 'uncommitted test cannot be omitted from review');

# Resume the real checkout with a partial test, mixed index, and an unfinished
# outer report. Merely entering this branch cannot establish hunk ownership.
my $task_dir = "memory/tasks/$recovery";
my $handover = "$task_dir/handover.md";
my $tests = "$task_dir/test-cases.md";
my $review = "$task_dir/review-report.md";
put("$product/format", "first partial implementation\n");
git('-C', $product, 'add', '--', 'format');
put("$product/format", "first partial implementation\nmanual edit\n");
put($tests, "Unfinished tester report\n");
git('-C', $product, 'remote', 'set-url', 'origin', "$tmp/unavailable");
$snapshot = snapshot();
($status, $out) = run_cmd($^X, $handler, 'task-start', $recovery);
is($status, 0, 'new chat resumes existing dirty task without origin or original brief');
like($out, qr/Manually completed brief/, 'reads current archive statement');
is((start($recovery))[0], 0, 'normal entry with saved brief also routes to reconciliation');
is_deeply(snapshot(), $snapshot, 're-entry preserves every file and both Git indexes');

my %pause = (head => $source, digest => 'missing', date => '2026-11-24', phase => 'impl',
    owner => 'team-lead', done => "base $remote_tip", in_flight => 'classify both hunks in format',
    blockers => 'ownership of manual edit', next => 'reconcile with owner');
sub handover_cmd {
    my ($action, $data) = @_;
    local $ENV{BEERPOWERS_HANDOVER_JSON} = $json->encode($data);
    return run_cmd($^X, $handler, 'handover', $recovery, $action);
}
is((handover_cmd('pause', \%pause))[0], 0, 'pause records unfinished work on dirty task branch');
my $paused = read_all($handover);
like($paused, qr/## Пауза.*impl.*\Q$source\E.*classify both hunks.*ownership of manual edit.*reconcile with owner/s,
    'handover contains current phase, revision, owner work, blocker and next step');
isnt((handover_cmd('pause', \%pause))[0], 0, 'stale handover digest rejected');
my $prefix = "# Notes\r\n\r\n```md\r\n## Пауза\r\n```\r\n\r\n";
my $suffix = "## User notes\r\n\r\nKeep this paragraph.\r\n";
put($handover, $prefix . ($paused =~ s/\n/\r\n/gr) . "\r\n" . $suffix);
$pause{digest} = sha256_hex(read_all($handover));
$pause{next} = 'resume tested scope';
is((handover_cmd('pause', \%pause))[0], 0, 'replace just the live pause among user notes');
my $updated = read_all($handover);
is($updated, $prefix . ($paused =~ s/reconcile with owner/resume tested scope/r =~ s/\n/\r\n/gr) . "\r\n" . $suffix,
    'manual sections, fenced example and original CRLF preserved byte for byte');
$pause{digest} = sha256_hex($updated);
($status, $out) = handover_cmd('pause', \%pause);
is("$status $out" =~ /0 .*No changes\./s, 1, 'duplicate pause is a no-op');
my %finish = (digest => $pause{digest}, head => $source, base => $remote_tip, tested => $source,
    reviewed => $source, verdict => 'APPROVED', exit => 0);
isnt((handover_cmd('clear', \%finish))[0], 0, 'dirty source cannot clear pause');
git('-C', $product, 'restore', '--staged', '--worktree', '--', 'format');
unlink "$product/unlisted.t" or die $!;
put($tests, "Full suite at $source, exit 0\n");
put($review, "NOT APPROVED at $implementation\nAPPROVED at $source\n");
for my $invalid ({tested => $implementation}, {reviewed => $implementation}, {verdict => 'NOT APPROVED'}, {exit => 1}) {
    isnt((handover_cmd('clear', {%finish, %$invalid}))[0], 0, 'stale or failed gate does not clear pause');
}
is(read_all($handover), $updated, 'failed gates preserve pause');
put($review, "APPROVED $source\n**NOT APPROVED** для source SHA `$source`\n");
isnt((handover_cmd('clear', \%finish))[0], 0, 'earlier approval cannot override latest rejection on same revision');
put($review, "APPROVED $source\n**APPROVED** для source SHA `$implementation`\n");
isnt((handover_cmd('clear', \%finish))[0], 0, 'older matching SHA in report cannot mask latest review of a different source');
put($review, "NOT APPROVED $implementation\nAPPROVED $source\n");
put($tests, "Full run: $source exit=0\nFull run: $source exit=1\n");
isnt((handover_cmd('clear', \%finish))[0], 0, 'latest failed full run supersedes previous green on same revision');
put($tests, "Full run: $source exit=0\n");
is((handover_cmd('clear', \%finish))[0], 0, 'complete before updating handover: clear current pause');
is(read_all($handover), $prefix . $suffix, 'only live pause was removed');
git('add', '--', $tests, $review, $handover);
git('commit', '-qm', 'record verified completion');
$finish{digest} = sha256_hex(read_all($handover));
$snapshot = snapshot();
($status, $out) = run_cmd($^X, $handler, 'task-start', $recovery);
is($status, 0, 'completed pilot re-enters on legacy setup');
like($out, qr/review-report\.md/, 'includes completed review in task materials');
($status, $out) = handover_cmd('clear', \%finish);
is($status, 0, 'last successful run and APPROVED at current revision accepted');
like($out, qr/No changes\./, 'completed task has no pending handover update');
is_deeply(snapshot(), $snapshot, 'completed re-entry creates no branches, commits or writes');
done_testing();
