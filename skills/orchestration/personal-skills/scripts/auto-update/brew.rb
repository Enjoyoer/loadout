# Loaded by update.sh through `brew ruby`. Use Homebrew's bottle installer, but
# never delegate package selection, dependency upgrades or cleanup to `upgrade`.
require "api/internal"
require "formula_installer"
require "linkage_checker"
require "find"
require "open3"

class BrewUpdate
  PREFIX = HOMEBREW_PREFIX
  NPM = PREFIX/"lib/node_modules/npm"
  KEG_DIRS = %w[bin sbin include lib share Frameworks etc].freeze
  ROOTS = (KEG_DIRS + %w[opt var/homebrew/linked]).freeze

  def initialize(name, from, to, backup)
    @name, @from, @to = name, from, to
    @backup = Pathname(backup)
    @created = []
  end

  def plan
    api = Homebrew::API::Internal
    api.fetch_packages_api!(stale_seconds: 0)
    valid, index = Homebrew::API.send(:verify_and_parse_jws, JSON.parse(api.cached_packages_json_file_path.read))
    raise "invalid Homebrew index signature" unless valid
    @root = Formula[@name]
    raise "signed target differs from #{@to}" unless @root.name == @name && @root.pkg_version.to_s == @to
    deps = @root.runtime_dependencies(read_from_tab: false, undeclared: false).map(&:to_formula)
    @changes = (deps + [@root]).uniq.reject do |f|
      data = index.fetch("formulae").fetch(f.name)
      raise "unsigned or stale metadata for #{f.name}" unless f.loaded_from_internal_api? && api.formula_hash(f.name) == data
      f != @root && f.opt_prefix.directory? && f.opt_prefix.realpath == f.prefix
    end
    pinned = @changes.select(&:pinned?).map(&:name)
    raise "pinned: #{pinned.join(', ')}" unless pinned.empty?
    @changes.each do |f|
      raise "node must be updated separately" if f.name == "node" && f != @root
      raise "no signed bottle for #{f.name}" unless f.bottle && f.bottle.resource.checksum.hexdigest == index["formulae"][f.name]["bottle_checksum"]
      raise "unsupported service or post-install: #{f.name}" if f.service? || f.post_install_defined? || (f.post_install_steps_defined? && f.name != "node")
      raise "existing destination #{f.prefix}" if f.prefix.exist? || f.prefix.symlink? || f.rack.symlink?
      if f.opt_prefix.symlink? || f.rack.exist?
        old = f.opt_prefix.realpath
        raise "ambiguous registration for #{f.name}" unless old.parent == f.rack && (old/"INSTALL_RECEIPT.json").file?
        raise "not an upgrade for #{f.name}" unless PkgVersion.parse(old.basename.to_s) < f.pkg_version
        raise "wrong linked keg for #{f.name}" unless f.keg_only? ? !f.linked_keg.symlink? : f.linked_keg.realpath == old
      end
      [f.name, *f.aliases].each do |name|
        link = PREFIX/"opt"/name
        next unless link.exist? || link.symlink?
        raise "foreign opt record #{link}" unless link.symlink? && link.realpath.parent == f.rack
      end
    end
    raise "active keg changed" unless @root.opt_prefix.realpath == @root.rack/@from
    # Receipts include runtime consumers not present in the latest formula graph.
    changed = @changes.map(&:name)
    records = (PREFIX/"opt").children + (PREFIX/"var/homebrew/linked").children
    records.select(&:directory?).map(&:realpath).uniq.each do |keg|
      next if changed.include?(keg.parent.basename.to_s)
      receipt = JSON.parse((keg/"INSTALL_RECEIPT.json").read)
      used = receipt.fetch("runtime_dependencies").map { |d| File.basename(d.fetch("full_name")) } & changed
      raise "#{keg.parent.basename} also uses #{used.join(', ')}" unless used.empty?
    end
    raise "unsafe backup" unless @backup.basename.to_s == "brew.#{@name}" && !@backup.symlink?
    raise "unresolved previous switch" if (@backup/"pending").exist?
    raise "unsafe opt directory" if (PREFIX/"opt/homebrew").directory? && !(PREFIX/"opt/homebrew").symlink?
    if @name == "node"
      raise "cannot save npm by rename" unless NPM.directory? && NPM.realpath == NPM && NPM.stat.dev == @backup.parent.stat.dev
    end
  end

  # Match the immediate link, not realpath: bin/npm can enter a different keg
  # and then point back out into the shared npm tree. Never follow directory links.
  def links
    owners = @changes.map { |f| "#{f.rack}/" }
    owners << "#{NPM}/" if @name == "node"
    result = {}
    ROOTS.each do |dir|
      root = PREFIX/dir
      next unless root.exist? || root.symlink?
      raise "unsafe link root #{root}" unless root.realpath == root
      Find.find(root.to_s, ignore_error: false) do |path|
        Find.prune if path == NPM.to_s
        next unless File.symlink?(path)
        target = File.readlink(path)
        result[path] = target if File.expand_path(target, File.dirname(path)).start_with?(*owners)
      end
    end
    result
  end

  def prepare(f)
    installer = FormulaInstaller.new(f, ignore_deps: true, force_bottle: true, skip_link: true,
                                    skip_post_install: true, installed_on_request: f == @root, quiet: true)
    installer.prelude
    raise "not a bottle: #{f.name}" unless installer.pour_bottle?
    installer.fetch
    installer
  end

  def switch(f, installer)
    # Acquire the installer's own lock before claiming a previously absent path
    # for rollback. A competing install must never become ours to delete.
    installer.send(:lock)
    raise "#{f.name} changed during staging" if f.pinned? || f.prefix.exist? || f.prefix.symlink?
    @created << [f.prefix, !f.rack.exist?]
    installer.install
    raise "unsupported external files" if %w[var .bottle].any? { |d| (f.prefix/d).exist? }
    raise "unsupported info index" if (f.prefix/"share/info").exist?
    # Keg.link can expand another package's directory link or replace a cask
    # link. Reject collisions before asking it to link anything.
    unless f.keg_only?
      KEG_DIRS.each do |dir|
        source = f.prefix/dir
        next unless source.directory?
        Find.find(source.to_s, ignore_error: false) do |path|
          dst = PREFIX/Pathname(path).relative_path_from(f.prefix)
          old = @before[dst.to_s]
          next if old && File.expand_path(old, dst.dirname).start_with?("#{f.rack}/")
          raise "link conflict #{dst}" if dst.symlink? || (dst.exist? && !(dst.directory? && File.directory?(path)))
        end
      end
    end
    installer.finish
    raise "failed to finish #{f.name}" if Homebrew.failed?
    @before.each do |path, target|
      source = File.expand_path(target, File.dirname(path))
      next unless source.start_with?("#{f.rack}/")
      relative = source.delete_prefix("#{f.rack}/").split("/", 2).last
      next unless path == f.linked_keg.to_s || path == (PREFIX/relative).to_s
      File.unlink(path) if File.symlink?(path)
    end
    Keg.new(f.prefix).link unless f.keg_only?
    install_npm(f) if f.name == "node"
  end

  def install_npm(f)
    NPM.rename(@backup/"npm")
    FileUtils.cp_r(f.prefix/"libexec/lib/node_modules/npm", NPM, preserve: true)
    %w[npm npx].each do |cmd|
      link = f.prefix/"bin"/cmd
      link.unlink
      link.make_symlink(NPM/"bin/#{cmd}-cli.js")
    end
    @before.each do |path, target|
      next unless path.start_with?("#{PREFIX}/share/man/")
      File.unlink(path) if File.expand_path(target, File.dirname(path)).start_with?("#{NPM}/man/")
    end
    NPM.glob("man/man{1,5,7}/{npm,npx,package-}*").each do |src|
      dst = PREFIX/"share"/src.relative_path_from(NPM)
      raise "unsafe manual directory" unless dst.parent.realpath == dst.parent
      dst.make_symlink(src)
    end
  end

  def health(version)
    CacheStoreDatabase.use(:linkage) do |db|
      @changes.each do |f|
        next if version == @from && !f.opt_prefix.exist?
        path = f.opt_prefix.realpath
        raise "wrong active keg #{f.name}" if version == @to && path != f.prefix
        raise "wrong linked keg #{f.name}" unless f.keg_only? || f.linked_keg.realpath == path
        check = LinkageChecker.new(Keg.new(path), cache_db: db, rebuild_cache: true)
        raise "broken linkage #{path}" if check.broken_library_linkage?(test: true)
      end
    end
    keg = @root.rack/version
    raise "wrong opt registration" unless @root.opt_prefix.realpath == keg
    if @name == "node"
      env = { "PATH" => "#{PREFIX}/bin:#{ENV.fetch('PATH')}" }
      %w[node npm npx].each do |cmd|
        bin = PREFIX/"bin"/cmd
        raise "wrong #{cmd} link" if (version == @to || cmd == "node") && bin.readlink.expand_path(bin.dirname) != keg/"bin"/cmd
        output, status = Open3.capture2(env, bin.to_s, "--version")
        expected = cmd == "node" ? "v#{version.split('_').first}" : JSON.parse((NPM/"package.json").read).fetch("version")
        raise "#{cmd} runtime failed" unless status.success? && output.strip == expected
      end
    end
    if @name == "python@3.14"
      raise "Python health failed" unless system((keg/"bin/python3.14").to_s, "-c", "import ssl, sqlite3")
    end
    pi = Pathname(Dir.home)/".local/share/loadout-pi-1.0.0"
    runtime = pi/"runtime.json"
    return unless runtime.file?
    python = JSON.parse(runtime.read).fetch("python")
    raise "credential health failed" unless system(python, (pi/"credential.py").to_s, runtime.to_s, out: File::NULL, err: File::NULL)
  end

  def restore
    current = links
    current.each { |path, target| File.unlink(path) unless @before[path] == target }
    if (@backup/"npm").directory?
      FileUtils.rm_r(NPM) if NPM.exist?
      (@backup/"npm").rename(NPM)
    end
    @before.each { |path, target| File.symlink(target, path) unless current[path] == target }
    @created.reverse_each do |path, new_rack|
      FileUtils.rm_r(path) if path.exist?
      path.parent.rmdir if new_rack && path.parent.directory?
    end
    raise "link restoration incomplete" unless links == @before
    health(@from)
  end

  def run
    plan
    health(@from)
    installers = @changes.to_h { |f| [f.prefix, prepare(f)] }
    plan
    raise "dependency plan changed" unless @changes.map(&:prefix) == installers.keys
    @before = links
    FileUtils.rm_r(@backup) if @backup.exist?
    @backup.mkdir
    pending = @backup/"pending"
    pending.write(JSON.generate(@before))
    begin
      @changes.each { |f| switch(f, installers.fetch(f.prefix)) }
      health(@to)
      pending.rename(@backup/"links.json")
    rescue Exception => error # include interrupts and Homebrew's SystemExit
      begin
        restore
        pending.unlink
      rescue Exception => failure
        warn "rollback FAILED (#{failure.message}); backup #{@backup}"
        exit 11
      end
      warn "rolled back to #{@from}: #{error.message}"
      exit 10
    end
  end
end

if $PROGRAM_NAME == __FILE__
  begin
    BrewUpdate.new(*ARGV).run
  rescue StandardError => error
    abort error.message
  end
end
