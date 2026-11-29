# Проверяет пути, checkout и служебные поля для операций в папке задачи.
use strict;
use warnings;
use Fcntl qw(:flock);
use Encode qw(encode decode);
use Digest::SHA qw(sha256_hex);
use File::Temp qw(tempfile);

# All paths and Git arguments are passed literally. Requests carry UTF-8 JSON in
# the environment so PowerShell 5.1 cannot reinterpret quotes in the brief.
sub task_text {
    my ($data, $key) = @_;
    my $value = $data->{$key};
    die "Missing task field: $key\n" unless defined $value && !ref($value) && $value =~ /\S/ && $value !~ /\0/;
    return encode('UTF-8', $value);
}

sub task_class {
    use utf8;
    my ($under_heading, $class);
    for my $line (split /\n/, decode('UTF-8', markdown_prose($_[0]))) {
        $line =~ s/^\s+|\s+$//g;
        $line =~ s/^[-*+]\s+//;
        $line =~ s/\*\*|\x60//g;
        next unless length $line;
        my ($value) = $under_heading ? $line : $line =~ /^Класс(?: задачи)?\s*:\s*(.*)$/i;
        $class = lc $1 if defined($value) && $value =~ /^(feature|фича|lean|trivial|тривиальная)(?=$|[\s.,;:()—-])/i;
        $under_heading = $line =~ /^#{1,6}\s+Класс\s*#*$/i;
    }
    return defined($class) && $class eq 'фича' ? 'feature' : $class;
}

sub task_path {
    my $path = safe_path(shift);
    my $parent = '.';
    for my $part (split '/', $path) {
        last unless -d $parent;
        opendir my $entries, $parent or die "$parent: $!\n";
        die "Case collision: $parent/$part\n"
            if grep { lc($_) eq lc($part) && $_ ne $part } readdir $entries;
        closedir $entries;
        $parent .= "/$part";
    }
    return $path;
}

sub working_status {
    return git_output('-C', $_[0], '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1',
        '--ignore-submodules=none', '--untracked-files=all', '-z');
}

sub check_checkout {
    my ($root) = @_;
    my $dir = "$root/.git";
    if (-f $dir && $root =~ m{\Aworktrees/(.+)/([^/]+)\z}) {
        my ($code, $repo) = ($1, $2);
        my $common = git_output('-C', $root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
        die "Unregistered product worktree: $root\n" unless $common eq
            git_output('-C', safe_path("projects/$repo"), 'rev-parse', '--path-format=absolute', '--git-common-dir')
            && git_output('-C', $root, 'branch', '--show-current') eq "$code\n";
        $dir = git_output('-C', $root, 'rev-parse', '--absolute-git-dir');
        chomp $dir;
    }
    die "Linked worktree or nonstandard Git directory: $root\n" unless -d $dir && !-l "$root/.git";
    for my $marker (qw(index.lock HEAD.lock MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_START rebase-apply rebase-merge sequencer)) {
        die "Git operation in progress: $dir/$marker\n" if -e "$dir/$marker";
    }
}

# Publish complete bytes. Temp files live in the outer Git directory, including
# after a process kill. Never expose a partially written Markdown or journal.
sub publish_task_file {
    my ($path, $body) = @_;
    my ($fh, $temp) = tempfile('beerpowers-write-XXXXXX', DIR => '.git', UNLINK => 1);
    binmode $fh;
    print {$fh} $body or die "$temp: $!\n";
    close $fh or die "$temp: $!\n";
    my $mask = umask;
    chmod((-e $path ? (stat $path)[2] & 0777 : 0666 & ~$mask), $temp) or die "$temp: $!\n";
    rename $temp, $path or die "Publish $path: $!\n";
}

sub validate_task_name {
    my ($code) = @_;
    die "Expected a descriptive task name\n"
        unless defined $code
        && $code =~ m{\A[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*\z}
        && length($code) <= 200;
    for my $part (split '/', $code) {
        die "Unsafe task name: $code\n" if $part =~ /(?:\.\.|\.$|\.lock$)/i
            || $part =~ /\A(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i
            || $part =~ /\A(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REBASE_HEAD|REVERT_HEAD|AUTO_MERGE)\z/i;
    }
    git_output('check-ref-format', '--branch', $code);
}

1;
