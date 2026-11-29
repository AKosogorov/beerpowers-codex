# Передаёт аргументы чтения постановки без повторного разбора в shell.
use strict;
use warnings;

sub run_integrated_task {
    my $node = $ENV{BEERPOWERS_NODE} || 'node';
    my $script = File::Basename::dirname(__FILE__) . '/task-integrations.mjs';
    if ($^O eq 'cygwin') {
        $node = Cygwin::win_to_posix_path($node) if $node =~ /^[A-Za-z]:/;
        $script = Cygwin::posix_to_win_path($script);
    }
    system {$node} $node, $script, 'task-start', @_;
    die "Could not start Node: $!\n" if $? == -1;
    exit($? & 127 ? 1 : $? >> 8);
}
1;
